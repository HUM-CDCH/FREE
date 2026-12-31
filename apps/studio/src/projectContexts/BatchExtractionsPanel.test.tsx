// @vitest-environment jsdom

import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import '@testing-library/jest-dom/vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PILOT_BATCH_SELECTION_LIMIT, type BatchExtractionMember } from '../../shared/batchExtraction.contract'
import { notifySchemaMutation } from '../schemaRevisions'
import { stabiliseSchemaRevision } from './schemaGovernance'
import BatchExtractionsPanel from './BatchExtractionsPanel'
import { TemplateExit, createTemplateExit } from './templateExitGuard'
import { defaultHttpBatchApi } from '../batchApi'
import type { NavigableRoute } from '../projectNavigation'
import {
  resetModelKeyResendForTesting,
  subscribeToModelKeyResend,
} from '../auth/authenticatedFetch'
import { setModelKeyAccount } from '../modelKeys/modelKeyHandoff'
import { saveModelKey } from '../modelKeys/modelKeyStore'
import type { SavedMethodState } from '../savedMethod'
import { chatRecipients, type ModelConfig } from '../../shared/modelConfig.contract'

// The account keeps every service default unless a test saves otherwise: each start then submits
// `{ models: null, settings: { <its slot>: null } }`.
const saved = vi.hoisted(() => {
  const config = (members: Partial<ModelConfig> = {}): ModelConfig => ({
    connections: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Local', provider: 'ollama', baseUrl: 'http://localhost:11434', hasKey: false }],
    routes: {
      interaction: { connectionId: '11111111-1111-4111-8111-111111111111', modelId: 'assistant-model' },
      schemaSuggestion: { connectionId: '11111111-1111-4111-8111-111111111111', modelId: 'template-model' },
    },
    extractionModels: {},
    ingestionModels: {},
    extractionSettings: {},
    ...members,
  })
  return { config, state: { status: 'ready', config: config() } as SavedMethodState, refresh: vi.fn() }
})
vi.mock('../savedMethod', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../savedMethod')>()),
  useSavedMethod: () => saved,
}))
// The account keeps every service default, which an Article run records explicitly.
const DEFAULTS_HEADLINE = 'Service defaults · Full source · Plain text · Source-label verification · Large checks in windows'
const SERVICE_DEFAULTS = { models: null, settings: { article: REFERENCE_ARTICLE } }

const projectContextId = '51000000-0000-4000-8000-000000000001'
const schemaRevisionId = '51000000-0000-4000-8004-000000000001'
const batchExtractionId = '51000000-0000-4000-8007-000000000001'
const failedDocumentId = '51000000-0000-4000-8001-000000000001'
const cancelledDocumentId = '51000000-0000-4000-8001-000000000002'
const extractionId = '51000000-0000-4000-8006-000000000001'
const batchSchemaSuggestionId = '51000000-0000-4000-8008-000000000001'

const documents = [
  { sourceDocumentId: failedDocumentId, name: 'Failed.pdf', pageCount: 2 },
  {
    sourceDocumentId: cancelledDocumentId,
    name: 'Cancelled.pdf',
    pageCount: 1,
  },
]

const batch = {
  batchExtractionId,
  projectContextId,
  schemaRevisionId,
  extractionSchemaId: '51000000-0000-4000-8003-000000000001',
  extractionSchemaName: 'Places',
  schemaRevisionNumber: 1,
  strategy: 'ARTICLE' as const,
  executionStatus: 'COMPLETED' as const,
  createdAt: '2026-08-14T10:42:00.000Z',
  trial: true,
  members: [
    {
      extractionId,
      sourceDocumentId: failedDocumentId,
      sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000001',
      executionStatus: 'FAILED' as BatchExtractionMember['executionStatus'],
      completed: false,
      reviewable: false,
      missingCount: 0,
      currentReview: null as BatchExtractionMember['currentReview'],
    },
    {
      extractionId: '51000000-0000-4000-8006-000000000002',
      sourceDocumentId: cancelledDocumentId,
      sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000002',
      executionStatus: 'STOPPED' as BatchExtractionMember['executionStatus'],
      completed: false,
      reviewable: false,
      missingCount: 0,
      currentReview: null as BatchExtractionMember['currentReview'],
    },
  ],
}

/** `member` once its durable Extraction completed with saved values to review (by default). */
function publishedMember(
  member: (typeof batch.members)[number],
  extraction: Partial<Pick<BatchExtractionMember, 'extractionId' | 'reviewable' | 'currentReview'>> = {},
) {
  return { ...member, executionStatus: 'COMPLETED' as const, completed: true, reviewable: true, ...extraction }
}

/** The chosen schema's current revision: its saved record scope is the batch's strategy (an Article by default). */
const chosenRevision = (recordScope: 'document' | 'records' | null = 'document') => ({
  schemaRevisionId,
  extractionSchemaId: batch.extractionSchemaId,
  revisionNumber: 1,
  origin: 'researcher-edit',
  createdAt: '2026-08-14T10:00:00.000Z',
  recordDescription: 'One place record.',
  recordScope,
  stabilisedAt: null as string | null,
  schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
})

/** Answers the chosen schema's reads (its current revision and its history), or null for any other request. */
function chosenSchemaRead(url: string, revision = chosenRevision()) {
  if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision })
  if (url.startsWith('/api/schema-revisions?')) return response({ revisions: [] })
  return null
}

const appendedRevisionId = '51000000-0000-4000-8004-000000000002'

/** Answers an append to the chosen schema: revision 2, with the record scope the write names, else revision 1's. */
function appendChosenRevision(init: RequestInit | undefined, writes: Array<Record<string, unknown>> = []) {
  const request = JSON.parse(String(init?.body)) as {
    recordDescription: string
    schemaNodes: unknown[]
    recordScope?: 'document' | 'records'
  }
  writes.push(request)
  return response({
    revision: {
      ...chosenRevision(request.recordScope ?? 'document'),
      schemaRevisionId: appendedRevisionId,
      revisionNumber: 2,
      createdAt: '2026-08-14T10:01:00.000Z',
      recordDescription: request.recordDescription,
      schemaNodes: request.schemaNodes,
    },
  })
}

/** Long enough for the template editor's ordinary save debounce. */
const SAVE_DEBOUNCE = { timeout: 3_000 }

/** A batch Run action once it can start: the chosen schema's revision, whose scope is the strategy, has been read. */

/** Run once it can be taken. Re-queried: the button is the open template's own, so it remounts when one opens. */
async function enabledRun(name: string) {
  await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled())
  return screen.getByRole('button', { name })
}

const suggestedDefinition = {
  recordDescription: 'One record.',
  schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
}

function readySuggestion(overrides: Record<string, unknown> = {}) {
  return {
    batchSchemaSuggestionId,
    projectContextId,
    selectionKey: 'a'.repeat(64),
    attempt: 1,
    executionStatus: 'COMPLETED',
    phase: 'READY',
    sourceKind: 'DOCUMENTS',
    columnFieldMapping: null,
    projectSpreadsheetVersionId: null,
    proposal: suggestedDefinition,
    sourceCoverage: null,
    failure: null,
    savedSchema: null as { extractionSchemaId: string; schemaRevisionId: string } | null,
    createdAt: '2026-08-15T10:00:00.000Z',
    sources: batch.members.map((member) => ({
      sourceDocumentId: member.sourceDocumentId,
      sourceRepresentationRevisionId: member.sourceRepresentationRevisionId,
    })),
    ...overrides,
  }
}

/** A project batch read (`latest=1`): with no Extraction run alone, each member is its document's newest. */
const projectRead = (batchExtractions: readonly { members: readonly { extractionId: string }[] }[]) => ({
  batchExtractions, latestExtractions: [], reviewedExtractions: [],
  newestExtractionIds: batchExtractions.flatMap((batch) => batch.members.map((member) => member.extractionId)),
})

function response(body: unknown) {
  const listed = body as { batchExtractions?: Parameters<typeof projectRead>[0] }
  return Response.json(listed.batchExtractions ? { ...projectRead(listed.batchExtractions), ...listed } : body)
}

it('reads the Batch Extractions again when a document or a template is deleted, not only on focus',async()=>{
  let listed={...batch,members:batch.members.map(member=>publishedMember(member))}
  const reads=vi.fn()
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
    const url=String(input)
    if(url.startsWith('/api/batch-extractions?')){reads();return response({batchExtractions:[listed]})}
    if(url.startsWith(`/api/batch-extractions/${batchExtractionId}?`))return response({batchExtraction:listed})
    if(url.startsWith('/api/batch-schema-suggestions?'))return response({batchSchemaSuggestions:[]})
    if(url.startsWith('/api/extraction-schemas?'))return response({extractionSchemas:[]})
    const schema=chosenSchemaRead(url);if(schema)return schema
    throw new Error(`Unexpected request: ${url}`)
  }))
  const props={projectContextId,openBatchExtractionId:batchExtractionId,pilotSchemaRevisionId:null,onNavigate:()=>{}}
  const view=render(<BatchExtractionsPanel {...props} sourceDocuments={documents}/>)
  await screen.findByText('2 completed')
  const before=reads.mock.calls.length
  // The second document is deleted: its member goes with it, and the list is read at once.
  listed={...listed,members:listed.members.slice(0,1)}
  view.rerender(<BatchExtractionsPanel {...props} sourceDocuments={documents.slice(0,1)}/>)
  await waitFor(()=>expect(reads.mock.calls.length).toBe(before+1))
  await screen.findByText('1 completed')
  // A template deleted elsewhere changes the project's summary (its Extractions went with it): read again.
  view.rerender(<BatchExtractionsPanel {...props} sourceDocuments={documents.slice(0,1)} summary={pilotSummary({extractionCount:0})}/>)
  await waitFor(()=>expect(reads.mock.calls.length).toBe(before+2))
})

it('refreshes project progress when a polled batch member completes',async()=>{
  let current={...batch,executionStatus:'RUNNING',members:[publishedMember(batch.members[0]),{...batch.members[1],executionStatus:'RUNNING'}]}
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
    const url=String(input)
    if(url.startsWith('/api/batch-extractions?'))return response({batchExtractions:[current]})
    if(url.startsWith(`/api/batch-extractions/${batchExtractionId}?`))return response({batchExtraction:current})
    if(url.startsWith('/api/batch-schema-suggestions?'))return response({batchSchemaSuggestions:[]})
    if(url.startsWith('/api/extraction-schemas?'))return response({extractionSchemas:[]})
    const schema=chosenSchemaRead(url);if(schema)return schema
    throw new Error(`Unexpected request: ${url}`)
  }))
  const onProgressChange=vi.fn()
  render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
    openBatchExtractionId={batchExtractionId} pilotSchemaRevisionId={null} onNavigate={()=>{}} onProgressChange={onProgressChange}/>)
  await screen.findByText('1 completed · 1 running')
  // The report runs in an effect after the render; clearing before it runs would count it as the completion's.
  await waitFor(()=>expect(onProgressChange).toHaveBeenCalled())
  onProgressChange.mockClear()
  current={...current,executionStatus:'COMPLETED',members:batch.members.map(member=>publishedMember(member))}
  fireEvent(window,new Event('focus'))
  await screen.findByText('2 completed')
  await waitFor(()=>expect(onProgressChange).toHaveBeenCalledOnce())
  fireEvent(window,new Event('focus'))
  await waitFor(()=>expect(onProgressChange).toHaveBeenCalledOnce())
})

/**
 * The panel is routed: the open Batch Extraction is a prop, and opening one is
 * a navigation. This stands in for the router so a click reaches the panel the
 * same way a real route change does.
 */
function RoutedPanel({
  batchExtractionId = null,
  onNavigate,
  sourceDocuments = documents,
}: {
  batchExtractionId?: string | null
  onNavigate: (route: NavigableRoute) => void
  sourceDocuments?: typeof documents
}) {
  const [open, setOpen] = useState<string | null>(batchExtractionId)
  return (
    <BatchExtractionsPanel
      projectContextId={projectContextId}
      sourceDocuments={sourceDocuments}
      openBatchExtractionId={open}
      pilotSchemaRevisionId={null}
      onNavigate={(route) => {
        if (route.kind === 'project' && route.tab === 'extractions') {
          setOpen(route.batchExtractionId ?? null)
        }
        onNavigate(route)
      }}
    />
  )
}

function renderPanel(
  onNavigate = vi.fn(),
  batchExtractionId?: string | null,
  sourceDocuments: typeof documents = documents,
) {
  render(
    <RoutedPanel
      batchExtractionId={batchExtractionId}
      onNavigate={onNavigate}
      sourceDocuments={sourceDocuments}
    />,
  )
  return onNavigate
}

afterEach(() => {
  cleanup()
  saved.state = { status: 'ready', config: saved.config() }
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setModelKeyAccount(null)
  resetModelKeyResendForTesting()
  localStorage.clear()
})

/** Opens a new Batch Extraction over every Source Document and chooses suggested fields; the panel then adopts the
 *  listed suggestion whose pins match the selection. */
async function openSuggestedFields() {
  fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
  await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
  fireEvent.change(screen.getByLabelText('Extraction Template'), {
    target: { value: '__suggest_common_fields__' },
  })
  return screen.findByLabelText('Suggested common fields')
}

describe('batch history beyond the first page', () => {
  const older = { ...batch, extractionSchemaName: 'Earlier selection', members: batch.members.map(member => publishedMember(member)) }
  const newer = Array.from({ length: 50 }, (_, index) => ({
    ...batch, batchExtractionId: `51000000-0000-4000-8007-${String(100 - index).padStart(12, '0')}`,
  }))
  const other = { ...older, batchExtractionId: '51000000-0000-4000-8007-000000000002', extractionSchemaName: 'Later selection' }

  function serveHistory() {
    const direct: string[] = []
    const pages: string[] = []
    const comparisons: [string | null, string | null][] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const params = new URL(url, 'http://test').searchParams
      if (url.startsWith('/api/batch-extractions?')) {
        const before = params.get('beforeBatchExtractionId')
        if (before) pages.push(before)
        return response({ batchExtractions: before ? [older] : newer })
      }
      if (url.startsWith('/api/batch-extractions/compare?')) {
        comparisons.push([params.get('baselineBatchId'), params.get('targetBatchId')])
        return Response.json({ error: { code: 'unavailable' } }, { status: 503 })
      }
      for (const item of [older, other]) {
        if (url === `/api/batch-extractions/${item.batchExtractionId}?projectContextId=${projectContextId}`) {
          direct.push(item.batchExtractionId)
          return response({ batchExtraction: item })
        }
      }
      return chosenSchemaRead(url) ?? Response.json({ error: { code: 'not_found' } }, { status: 404 })
    }))
    return { direct, pages, comparisons }
  }

  it('loads the next 50 from the last listed ID and opens the selected older batch', async () => {
    const { pages } = serveHistory()
    const navigate = renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Show older batches' }))
    fireEvent.click(await screen.findByText(/Earlier selection/))
    expect(pages[0]).toBe(newer.at(-1)!.batchExtractionId)
    expect(navigate).toHaveBeenCalledWith({ kind: 'project', projectContextId, tab: 'extractions', batchExtractionId })
    expect(await screen.findByRole('button', { name: 'Review in grid' })).toBeEnabled()
  })

  it('finds the newest batch needing review past 50 other batches without expanding the history', async () => {
    const { pages, direct } = serveHistory()
    const onNavigate = vi.fn()
    const onGuidedRequestHandled = vi.fn()
    render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
      openBatchExtractionId={null} pilotSchemaRevisionId={null} summary={pilotSummary({ phase: 'review', schemaStabilised: true })}
      guidedRequest="review" onGuidedRequestHandled={onGuidedRequestHandled} onNavigate={onNavigate} />)
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({
      kind: 'project', projectContextId, tab: 'extractions', batchExtractionId, view: 'grid',
    }))
    expect(onGuidedRequestHandled).toHaveBeenCalledOnce()
    expect(pages).toEqual([newer.at(-1)!.batchExtractionId])
    expect(direct).toEqual([])
    expect(screen.queryByText(/Earlier selection/)).not.toBeInTheDocument()
  })

  it('resolves a deep link without scanning older pages and exports the selected members', async () => {
    const { direct, pages } = serveHistory()
    const download = vi.spyOn(defaultHttpBatchApi, 'exportBatch').mockResolvedValue(true)
    try {
      const navigate = renderPanel(vi.fn(), batchExtractionId)
      fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
      fireEvent.click(await screen.findByRole('button', { name: 'JSON file' }))
      await waitFor(() => expect(download).toHaveBeenCalledOnce())
      expect(download.mock.calls[0]![0]).toMatchObject({ batchExtractionId, name: older.extractionSchemaName })
      expect(download.mock.calls[0]![1].map(item => item.extractionId)).toEqual(older.members.map(item => item.extractionId))
      fireEvent.click(screen.getByRole('button', { name: 'Review in grid' }))
      expect(navigate).toHaveBeenCalledWith({ kind: 'project', projectContextId, tab: 'extractions', batchExtractionId, view: 'grid' })
      expect(direct).toEqual([batchExtractionId])
      expect(pages).toEqual([])
    } finally {
      download.mockRestore()
    }
  })

  it('keeps both linked rounds separate from the loaded pages when swapping the comparison', async () => {
    const { direct, comparisons, pages } = serveHistory()
    const pair = (baselineBatchId: string, targetBatchId: string) =>
      <BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
        openBatchExtractionId={null} pilotSchemaRevisionId={null} onNavigate={vi.fn()}
        openBatchCompare={{ baselineBatchId, targetBatchId }} />
    const { rerender } = render(pair(batchExtractionId, other.batchExtractionId))
    await waitFor(() => expect(comparisons).toEqual([[batchExtractionId, other.batchExtractionId]]))
    expect(direct).toEqual([batchExtractionId, other.batchExtractionId])
    const options = () => Array.from((screen.getByRole('combobox', { name: 'Earlier round' }) as HTMLSelectElement).options)
    const linked = () => options().filter(option => option.label.startsWith('Linked round')).map(option => option.value)
    const ids = linked()
    expect(ids.toSorted()).toEqual([batchExtractionId, other.batchExtractionId].toSorted())
    rerender(pair(other.batchExtractionId, batchExtractionId))
    await waitFor(() => expect(comparisons.at(-1)).toEqual([other.batchExtractionId, batchExtractionId]))
    await waitFor(() => expect(direct).toHaveLength(4))
    expect(linked()).toEqual(ids)
    expect(screen.getByRole('combobox', { name: 'Earlier round' })).toHaveValue(other.batchExtractionId)
    expect(pages).toEqual([])
  })
})

describe('BatchExtractionsPanel', () => {
  it('compares batches with results instead of defaulting to the newest batch with failed members', async () => {
    const earlier = {
      ...batch,
      members: [publishedMember(batch.members[0]!)],
    }
    const later = {
      ...batch,
      batchExtractionId: '51000000-0000-4000-8007-000000000002',
      createdAt: '2026-08-15T10:42:00.000Z',
      members: [publishedMember(batch.members[1]!)],
    }
    const failed = {
      ...batch,
      batchExtractionId: '51000000-0000-4000-8007-000000000003',
      createdAt: '2026-08-16T10:42:00.000Z',
      members: [{
        ...batch.members[0]!,
        extractionId: '51000000-0000-4000-8006-000000000003',
      }],
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) {
        return response({ batchExtractions: [failed, later, earlier] })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))
    const onNavigate = renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: 'Compare batches' }))

    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'project',
      projectContextId,
      tab: 'extractions',
      compare: { baselineBatchId: earlier.batchExtractionId, targetBatchId: later.batchExtractionId },
    })
  })

  it.each(['pilot', 'custom'] as const)('starts %s on the active template and stops stale admission after a switch', async kind => {
    const other = { ...chosenRevision(), extractionSchemaId: '51000000-0000-4000-8003-000000000002',
      schemaRevisionId: appendedRevisionId, recordDescription: 'Another template.' }
    const revisions = [other, chosenRevision()]
    const starts: string[] = []
    const onSelectTemplate = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/batch-extractions' && init?.method === 'POST') starts.push(String(init.body))
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith('/api/extraction-schemas?')) return response({ extractionSchemas: revisions.map(revision => ({
        extractionSchemaId: revision.extractionSchemaId, createdAt: revision.createdAt,
        name: revision === other ? 'Other' : 'Places',
        currentRevision: { schemaRevisionId: revision.schemaRevisionId, revisionNumber: revision.revisionNumber,
          origin: revision.origin, createdAt: revision.createdAt },
      })) })
      if (url.startsWith(`/api/schema-revisions/${appendedRevisionId}?`)) return response({ revision: other })
      return chosenSchemaRead(url) ?? response({})
    }))
    const confirmation = Promise.withResolvers<boolean>()
    const onConfirmBatchAction = vi.fn(() => confirmation.promise)
    const props = { projectContextId, openBatchExtractionId: null, pilotSchemaRevisionId: null,
      onNavigate: vi.fn(), sourceDocuments: documents, onSelectTemplate, onConfirmBatchAction }
    const view = render(<BatchExtractionsPanel {...props} activeTemplateId={batch.extractionSchemaId}
      summary={pilotSummary({ phase: 'pilot' })} guidedRequest={kind === 'pilot' ? 'pilot' : null} />)
    if (kind === 'custom') fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    expect(await screen.findByText('One place record.')).toBeVisible()
    expect(screen.getByLabelText('Extraction Template')).toHaveValue(batch.extractionSchemaId)
    const start = screen.getByRole('button', { name: 'Run 2 Source Documents' })
    await waitFor(() => expect(start).toBeEnabled())
    fireEvent.click(start)
    await waitFor(() => expect(onConfirmBatchAction).toHaveBeenCalledTimes(1))
    view.rerender(<BatchExtractionsPanel {...props} activeTemplateId={other.extractionSchemaId}
      summary={pilotSummary({ currentSchemaRevisionId: appendedRevisionId })} />)
    if (kind === 'pilot') {
      // Even returning to the same template cannot revive the old confirmation.
      view.rerender(<BatchExtractionsPanel {...props} activeTemplateId={batch.extractionSchemaId}
        summary={pilotSummary({ phase: 'pilot' })} />)
    }
    await act(async () => { confirmation.resolve(true) })
    expect(starts).toEqual([])
    if (kind === 'pilot') {
      expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeEnabled()
      view.rerender(<BatchExtractionsPanel {...props} activeTemplateId={other.extractionSchemaId}
        summary={pilotSummary({ currentSchemaRevisionId: appendedRevisionId })} />)
    }
    expect(await screen.findByText(/The active template changed/)).toBeVisible()
    const run = screen.getByRole('button', { name: 'Run 2 Source Documents' })
    expect(run).toBeDisabled()
    fireEvent.click(run)
    expect(starts).toEqual([])
    if (kind === 'custom') {
      fireEvent.change(screen.getByLabelText('Extraction Template'), { target: { value: other.extractionSchemaId } })
      expect(onSelectTemplate).toHaveBeenCalledWith(other.extractionSchemaId)
      expect(await screen.findByText('Another template.')).toBeVisible()
      expect(screen.queryByText(/The active template changed/)).not.toBeInTheDocument()
    }
  })

  it('reads the latest saved revision before reopening a template after switching', async () => {
    const otherSchemaId = '51000000-0000-4000-8003-000000000002'
    const otherRevisionId = '51000000-0000-4000-8004-000000000003'
    const other = { ...chosenRevision(), extractionSchemaId: otherSchemaId, schemaRevisionId: otherRevisionId, recordDescription: 'Another template.' }
    let current = chosenRevision()
    const schemaList = () => response({ extractionSchemas: [current, other].map(revision => ({
      extractionSchemaId: revision.extractionSchemaId,
      name: revision.extractionSchemaId === otherSchemaId ? 'Other' : 'Places',
      createdAt: revision.createdAt,
      currentRevision: { schemaRevisionId: revision.schemaRevisionId, revisionNumber: revision.revisionNumber, origin: revision.origin, createdAt: revision.createdAt },
    })) })
    const refreshing = Promise.withResolvers<Response>()
    let holdList = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith('/api/extraction-schemas?')) return holdList ? refreshing.promise : schemaList()
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: chosenRevision() })
      if (url.startsWith(`/api/schema-revisions/${appendedRevisionId}?`)) return response({ revision: current })
      if (url.startsWith(`/api/schema-revisions/${otherRevisionId}?`)) return response({ revision: other })
      if (url.startsWith('/api/schema-revisions?')) return response({ revisions: [] })
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findByText('One place record.')
    fireEvent.change(screen.getByLabelText('Extraction Template'), { target: { value: otherSchemaId } })
    await screen.findByText('Another template.')

    // The first template was saved since the preparation screen cached its head (here, by another tab).
    current = { ...current, schemaRevisionId: appendedRevisionId, revisionNumber: 2, recordDescription: 'Latest saved description.' }
    holdList = true
    fireEvent.change(screen.getByLabelText('Extraction Template'), { target: { value: batch.extractionSchemaId } })
    expect(screen.queryByLabelText('Extraction Template fields')).not.toBeInTheDocument()
    expect(screen.queryByText('One place record.')).not.toBeInTheDocument()
    await act(async () => { refreshing.resolve(schemaList()) })
    expect(await screen.findByText('Latest saved description.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveTextContent('Latest saved description.')
  })

  it('does not abort a slow poll to start the next interval refresh', async () => {
    vi.useFakeTimers()
    const runningBatch = { ...batch, executionStatus: 'RUNNING' as const }
    const slowRead = Promise.withResolvers<Response>()
    let batchReads = 0
    let abortedReads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?')) {
          batchReads += 1
          if (batchReads === 1)
            return Promise.resolve(
              response({ batchExtractions: [runningBatch] }),
            )
          init?.signal?.addEventListener('abort', () => {
            abortedReads += 1
          })
          return slowRead.promise
        }
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return Promise.resolve(response({ batchSchemaSuggestions: [] }))
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(batchReads).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(batchReads).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })

    expect(batchReads).toBe(2)
    expect(abortedReads).toBe(0)
    slowRead.resolve(response({ batchExtractions: [runningBatch] }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  })

  it('renders markup-like batch template and member names as inert text', async () => {
    const schemaName = '<img src=x onerror="batch-secret">'
    const sourceName = '<script>member-secret</script>.pdf'
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?'))
        return response({
          batchExtractions: [{ ...batch, extractionSchemaName: schemaName }],
        })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
        return response({
          revision: {
            schemaRevisionId,
            extractionSchemaId: batch.extractionSchemaId,
            revisionNumber: 1,
            origin: 'researcher-edit',
            createdAt: '2026-08-14T10:00:00.000Z',
            stabilisedAt: null,
            recordDescription: 'One record.',
            recordScope: 'document',
            schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
          },
        })
      if (url.startsWith('/api/batch-schema-suggestions?'))
        return response({ batchSchemaSuggestions: [] })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    renderPanel(vi.fn(), null, [
      { ...documents[0], name: sourceName },
      documents[1],
    ])

    fireEvent.click(await screen.findByText(`${schemaName} · Template Revision 1`))
    expect(await screen.findByText(sourceName, { exact: true })).toBeVisible()
    expect(document.querySelector('img[src="x"]')).toBeNull()
    expect(document.querySelector('script')).toBeNull()
  })

  it('bounds a Batch Extraction list outage and retries the same screen', async () => {
    let listReads = 0
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) {
        listReads += 1
        return listReads === 1
          ? Response.json(
              {
                error: {
                  code: 'persistence_unavailable',
                  message: 'Batch Extraction storage is unavailable.',
                },
              },
              { status: 503 },
            )
          : response({ batchExtractions: [batch] })
      }
      if (url.startsWith('/api/batch-schema-suggestions?'))
        return response({ batchSchemaSuggestions: [] })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not load Batch Extractions. Batch Extraction storage is unavailable.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Places · Template Revision 1')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(listReads).toBe(2)
  })

  it('allows exactly 50 selected sources and gates 51 in existing and suggested modes', async () => {
    const manyDocuments = Array.from({ length: 51 }, (_, index) => ({
      sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
      name: `Source ${String(index + 1).padStart(2, '0')}.pdf`,
      pageCount: 1,
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        // Stabilised, so this test's 50/51 boundary is the only thing
        // gating Run — independent of the newer stabilise-for-collection-
        // scale rule (guided-workflow-phases), which is exercised by its
        // own tests instead.
        const chosen = chosenSchemaRead(url, {
          ...chosenRevision(),
          stabilisedAt: '2026-08-14T10:00:00.000Z',
        })
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel(vi.fn(), null, manyDocuments)

    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    const checkboxes = await screen.findAllByRole('checkbox')
    expect(checkboxes).toHaveLength(51)
    // The chosen Schema Revision (stabilised, per this fixture) loads
    // independently of the document checkboxes; wait for it so the later
    // Run-enabled assertions aren't racing that fetch.
    await screen.findByText(/This template is approved for batch extraction/)
    expect(screen.getByText(/takes at most 50/)).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Run 51 Source Documents' }),
    ).toBeDisabled()

    fireEvent.click(checkboxes[0]!)
    expect(screen.queryByText(/takes at most 50/)).not.toBeInTheDocument()
    await enabledRun('Run 50 Source Documents')

    fireEvent.change(screen.getByLabelText('Extraction Template'), {
      target: { value: '__suggest_common_fields__' },
    })
    expect(
      screen.getByRole('button', { name: 'Suggest common fields' }),
    ).toBeEnabled()
    fireEvent.click(checkboxes[0]!)
    expect(
      screen.getByRole('button', { name: 'Suggest common fields' }),
    ).toBeDisabled()
  })

  it('pre-selects a template and up to 3 Source Documents when starting a Pilot Extraction', async () => {
    const manyDocuments = Array.from({ length: 6 }, (_, index) => ({
      sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
      name: `Source ${String(index + 1).padStart(2, '0')}.pdf`,
      pageCount: 1,
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({
            revision: {
              schemaRevisionId,
              extractionSchemaId: batch.extractionSchemaId,
              revisionNumber: 1,
              origin: 'researcher-edit',
              createdAt: '2026-08-14T10:00:00.000Z',
              stabilisedAt: null,
              recordDescription: 'One place record.',
              schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
            },
          })
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={manyDocuments}
      openBatchExtractionId={null} pilotSchemaRevisionId={null} onNavigate={() => {}}
      summary={pilotSummary({ phase: 'pilot', currentSchemaRevisionReviewed: false })} guidedRequest="pilot" />)

    expect(await screen.findAllByRole('checkbox')).toHaveLength(6)
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    // The checkbox's accessible name includes the trailing page-count text
    // ("Source 01.pdf 1 page"), so these match on the filename prefix.
    for (const name of [/^Source 01\.pdf/, /^Source 02\.pdf/, /^Source 03\.pdf/])
      expect(screen.getByRole('checkbox', { name })).toBeChecked()
    for (const name of [/^Source 04\.pdf/, /^Source 05\.pdf/, /^Source 06\.pdf/])
      expect(screen.getByRole('checkbox', { name })).not.toBeChecked()
    expect(
      within(screen.getByLabelText('Extraction Template')).getByRole('option', {
        name: /Places/,
        selected: true,
      }),
    ).toBeInTheDocument()

    // Still free to change: unchecking one and checking another works
    // exactly like the manual selection flow.
    fireEvent.click(screen.getByRole('checkbox', { name: /^Source 01\.pdf/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^Source 04\.pdf/ }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    // The workflow's pilot runs its Current Schema Revision: no other schema, no suggestion, no skipping ahead.
    expect(screen.getByLabelText('Extraction Template')).toBeDisabled()
    expect(screen.queryByRole('option', { name: 'Suggest fields from selected sources' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Skip/)).not.toBeInTheDocument()
  })

  function stubPilotPreparation(open?: () => Promise<Response>, listed: typeof batch[] = []) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (open && url === '/api/batch-extractions' && init?.method === 'POST') return open()
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: listed })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        const chosen = chosenSchemaRead(url, chosenRevision())
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
  }

  it.each(['open', 'rerun'])('keeps batch recipients visible and refuses a changed model before %s', async kind => {
    const confirmation = Promise.withResolvers<boolean>()
    const confirm = vi.fn(() => confirmation.promise)
    const open = vi.fn(async () => response({ batchExtraction: batch, disposition: 'created' }))
    stubPilotPreparation(open, kind === 'open' ? [] : [batch])
    const props = { projectContextId, sourceDocuments: documents, onNavigate: vi.fn(),
      openBatchExtractionId: kind === 'open' ? null : batchExtractionId,
      pilotSchemaRevisionId: kind === 'open' ? schemaRevisionId : null, onConfirmBatchAction: confirm }
    const models = (reasoning: string) => saved.config({ extractionModels: { fields: 'fields-a', reasoning } })
    saved.state = { status: 'ready', config: models('reasoning-a') }
    const view = render(<BatchExtractionsPanel {...props} />)
    const button = kind === 'open' ? 'Run 2 Source Documents' : 'Run again'
    const run = await enabledRun(button)
    expect(screen.getByText('Field values: fields-a · Reasoning: reasoning-a')).toBeVisible()
    fireEvent.click(run)
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    saved.state = { status: 'ready', config: models('reasoning-b') }
    view.rerender(<BatchExtractionsPanel {...props} />)
    await act(async () => confirmation.resolve(true))
    expect(await screen.findByText(/The extraction models changed/)).toBeVisible()
    expect(open).not.toHaveBeenCalled()
    expect(screen.getByText('Field values: fields-a · Reasoning: reasoning-b')).toBeVisible()
    fireEvent.click(await enabledRun(button))
    await waitFor(() => expect(open).toHaveBeenCalledOnce())
  })

  it.each(['confirmation', 'admission'])('keeps the new document selection across a pending %s', async phase => {
    const confirmation = Promise.withResolvers<boolean>()
    const reply = Promise.withResolvers<Response>()
    const confirm = vi.fn(() => phase === 'confirmation' ? confirmation.promise : Promise.resolve(true))
    const open = vi.fn(() => reply.promise)
    stubPilotPreparation(open)
    const onNavigate = vi.fn()
    render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents} onNavigate={onNavigate}
      openBatchExtractionId={null} pilotSchemaRevisionId={schemaRevisionId} onConfirmBatchAction={confirm} />)
    fireEvent.click(await enabledRun('Run 2 Source Documents'))
    await waitFor(() => expect(phase === 'confirmation' ? confirm : open).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    await act(async () => {
      confirmation.resolve(true)
      reply.resolve(response({ batchExtraction: batch, disposition: 'created' }))
    })
    expect(open).toHaveBeenCalledTimes(phase === 'confirmation' ? 0 : 1)
    expect(await enabledRun('Run 1 Source Document')).toBeVisible()
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it("an approved template's hand-off opens the pilot preparation once the Source Documents have loaded", async () => {
    stubPilotPreparation()
    const props = { projectContextId, openBatchExtractionId: null, pilotSchemaRevisionId: schemaRevisionId, onNavigate: () => {} }
    // The project's documents are still loading when the approval lands here.
    const view = render(<BatchExtractionsPanel {...props} sourceDocuments={[]} />)
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    view.rerender(<BatchExtractionsPanel {...props} sourceDocuments={documents} />)

    expect(await screen.findByText('2 selected')).toBeInTheDocument()
    expect(screen.getByText(/Try your template on 2-3 documents first\./)).toBeVisible()
  })

  it('the workflow bar\'s "Next: Try template on a few documents" opens the pilot preparation, once the documents are there', async () => {
    stubPilotPreparation()
    const onGuidedRequestHandled = vi.fn()
    const props = { projectContextId, openBatchExtractionId: null, pilotSchemaRevisionId: null, onNavigate: () => {}, guidedRequest: 'pilot' as const, onGuidedRequestHandled }
    const view = render(<BatchExtractionsPanel {...props} sourceDocuments={[]} />)
    expect(onGuidedRequestHandled).not.toHaveBeenCalled()

    view.rerender(<BatchExtractionsPanel {...props} sourceDocuments={documents} />)

    expect(await screen.findByText('2 selected')).toBeInTheDocument()
    expect(onGuidedRequestHandled).toHaveBeenCalledOnce()
  })

  it('disables Run for a collection-scale selection against an unstabilised Template Revision, and says approval is in the chat', async () => {
    const manyDocuments = Array.from(
      { length: PILOT_BATCH_SELECTION_LIMIT + 1 },
      (_, index) => ({
        sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
        name: `Source ${String(index + 1).padStart(2, '0')}.pdf`,
        pageCount: 1,
      }),
    )
    const stabilisedAt: string | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({
            revision: {
              schemaRevisionId,
              extractionSchemaId: batch.extractionSchemaId,
              revisionNumber: 1,
              origin: 'researcher-edit',
              createdAt: '2026-08-14T10:00:00.000Z',
              stabilisedAt,
              recordDescription: 'One place record.',
              recordScope: 'document',
              schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
            },
          })
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel(vi.fn(), null, manyDocuments)

    // "Custom Batch Extraction" pre-selects every Source Document, which is
    // already over the pilot limit for this fixture.
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findAllByRole('checkbox')
    const selectionCount = manyDocuments.length
    expect(
      await screen.findByText(/isn.t approved for batch extraction yet/),
    ).toBeVisible()
    expect(
      screen.getByRole('button', {
        name: `Run ${selectionCount} Source Documents`,
      }),
    ).toBeDisabled()

    // Deselecting down to a pilot-sized selection re-enables Run without
    // needing the schema to be stabilised.
    fireEvent.click(
      screen.getByRole('checkbox', { name: /^Source 06\.pdf/ }),
    )
    expect(
      screen.getByRole('button', {
        name: `Run ${selectionCount - 1} Source Documents`,
      }),
    ).toBeEnabled()

    // Re-selecting the full set disables Run again and says where approval happens; the panel never approves.
    fireEvent.click(
      screen.getByRole('checkbox', { name: /^Source 06\.pdf/ }),
    )
    expect(
      screen.getByRole('button', {
        name: `Run ${selectionCount} Source Documents`,
      }),
    ).toBeDisabled()
    expect(screen.getByText(/^Approve the template in the chat to run more than/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve for batch extraction' })).not.toBeInTheDocument()
  })

  it('selects every source document by default and toggles the full selection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({ extractionSchemas: [] })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )

    const checkboxes = await screen.findAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    checkboxes.forEach((checkbox) => expect(checkbox).toBeChecked())
    expect(
      screen.getByRole('button', { name: 'Run 2 Source Documents' }),
    ).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Unselect all' }))

    checkboxes.forEach((checkbox) => expect(checkbox).not.toBeChecked())
    expect(screen.getByText('0 selected')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Select all' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))

    checkboxes.forEach((checkbox) => expect(checkbox).toBeChecked())
    expect(screen.getByText('2 selected')).toBeVisible()
  })

  it('edits and saves a saved template with the shared template workbench', async () => {
    const addEventListener = vi.spyOn(window, 'addEventListener')
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const definition = JSON.parse(String(init.body))
          return response({
            revision: {
              schemaRevisionId:
                '51000000-0000-4000-8004-000000000002',
              extractionSchemaId: batch.extractionSchemaId,
              revisionNumber: 2,
              origin: 'researcher-edit',
              createdAt: '2026-08-14T10:01:00.000Z',
              stabilisedAt: null,
              recordDescription: definition.recordDescription,
              recordScope: definition.recordScope ?? 'document',
              schemaNodes: definition.schemaNodes,
            },
          })
        }
        if (url.startsWith('/api/schema-revisions?'))
          return response({ revisions: [] })
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({
            batchExtraction: { ...batch, members: [] },
            disposition: 'created',
          })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({
            revision: {
              schemaRevisionId,
              extractionSchemaId: batch.extractionSchemaId,
              revisionNumber: 1,
              origin: 'researcher-edit',
              createdAt: '2026-08-14T10:00:00.000Z',
              stabilisedAt: null,
              recordDescription: 'One place record.',
              recordScope: 'document',
              schemaNodes: [
                { id: 'place', name: 'place', type: 'string' },
              ],
            },
          })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )

    const schema = await screen.findByLabelText('Extraction Template fields')
    expect(await within(schema).findByText('One place record.')).toBeVisible()
    expect(within(schema).getByText('place')).toBeVisible()
    expect(within(schema).getByRole('button', { name: 'Fields' })).toBeVisible()
    expect(within(schema).getByRole('button', { name: 'Code' })).toBeVisible()
    expect(
      within(schema).getByPlaceholderText('Describe a change to the template…'),
    ).toBeVisible()

    fireEvent.click(within(schema).getByRole('button', { name: 'Edit place' }))
    fireEvent.change(within(schema).getByPlaceholderText('field_name'), {
      target: { value: 'location' },
    })
    fireEvent.click(within(schema).getByRole('button', { name: 'Save' }))
    expect(addEventListener).toHaveBeenCalledWith(
      'beforeunload',
      expect.any(Function),
    )
    addEventListener.mockRestore()

    // The ordinary editor's save debounce applies here too.
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            url === '/api/schema-revisions' && init?.method === 'POST',
        ),
      ).toBe(true),
    SAVE_DEBOUNCE)
    const save = fetch.mock.calls.find(
      ([url, init]) =>
        url === '/api/schema-revisions' && init?.method === 'POST',
    )
    expect(JSON.parse(String(save?.[1]?.body)).schemaNodes[0].name).toBe(
      'location',
    )

    fireEvent.click(
      screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!,
    )
    fireEvent.click(await enabledRun('Run 1 Source Document'))
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            url === '/api/batch-extractions' && init?.method === 'POST',
        ),
      ).toBe(true),
    )
    const open = fetch.mock.calls.find(
      ([url, init]) =>
        url === '/api/batch-extractions' && init?.method === 'POST',
    )
    expect(JSON.parse(String(open?.[1]?.body)).schemaRevisionId).toBe(
      '51000000-0000-4000-8004-000000000002',
    )
  })

  it('a Run inside the save debounce saves first and admits that revision; a refused Run keeps the edit, and its retry starts once', async () => {
    const order: string[] = []
    const opens: Array<Record<string, unknown>> = []
    let refuse = true
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/schema-revisions' && init?.method === 'POST') {
        order.push('append')
        return appendChosenRevision(init)
      }
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId,
            name: 'Places',
            createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      if (url === '/api/batch-extractions' && init?.method === 'POST') {
        order.push('open')
        opens.push(JSON.parse(String(init.body)))
        if (refuse) {
          refuse = false
          return Response.json({ error: { code: 'persistence_unavailable', message: 'Batch storage is unavailable.' } }, { status: 503 })
        }
        return response({ batchExtraction: { ...batch, schemaRevisionId: appendedRevisionId }, disposition: 'created' })
      }
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    const schema = await screen.findByLabelText('Extraction Template fields')
    await within(schema).findByText('place')
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)

    // The edit waits out the debounce; Run does not.
    fireEvent.click(within(schema).getByRole('button', { name: 'Edit place' }))
    fireEvent.change(within(schema).getByPlaceholderText('field_name'), { target: { value: 'location' } })
    fireEvent.click(within(schema).getByRole('button', { name: 'Save' }))
    expect(order).toEqual([])
    fireEvent.click(await enabledRun('Run 1 Source Document'))
    await waitFor(() => expect(order).toEqual(['append', 'open']))
    expect(opens[0]).toMatchObject({ schemaRevisionId: appendedRevisionId, strategy: 'ARTICLE' })

    // Refused: nothing started, and the saved edit is still the template.
    expect(await screen.findByText('Batch storage is unavailable.')).toBeVisible()
    expect(within(screen.getByLabelText('Extraction Template fields')).getByText('location')).toBeVisible()
    const retry = await enabledRun('Run 1 Source Document')
    fireEvent.click(retry)
    fireEvent.click(retry)
    await screen.findByRole('button', { name: /Places/ })
    expect(order).toEqual(['append', 'open', 'open'])
    expect(opens[1]).toMatchObject({ schemaRevisionId: appendedRevisionId })
  })

  it('clears the batch approval when an in-place edit appends an unstabilised Revision', async () => {
    const documents = Array.from({ length: 6 }, (_, index) => ({
      sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
      name: `Source ${String(index + 1).padStart(2, '0')}.pdf`,
      pageCount: 1,
    }))
    const writes: Array<Record<string, unknown>> = []
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/schema-revisions' && init?.method === 'POST')
          return appendChosenRevision(init, writes)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        const chosen = chosenSchemaRead(url, {
          ...chosenRevision(),
          stabilisedAt: '2026-08-14T10:00:00.000Z',
        })
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel(vi.fn(), null, documents)

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    expect(
      await screen.findByText(/is approved for batch extraction/),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Run 6 Source Documents' }),
    ).toBeEnabled()

    const schema = await screen.findByLabelText('Extraction Template fields')
    fireEvent.click(within(schema).getByRole('button', { name: 'Edit place' }))
    fireEvent.change(within(schema).getByPlaceholderText('field_name'), {
      target: { value: 'location' },
    })
    fireEvent.click(within(schema).getByRole('button', { name: 'Save' }))
    // The unsaved edit already withdraws the approval; its save then appends the unstabilised revision.
    expect(
      await screen.findByText(/isn't approved for batch extraction yet/),
    ).toBeVisible()
    await waitFor(() => expect(writes).toHaveLength(1), SAVE_DEBOUNCE)
    expect(
      screen.queryByText(/is approved for batch extraction/),
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Run 6 Source Documents' }),
    ).toBeDisabled()
  })

  it('shows the saved advanced settings; a method_changed refusal opens them with a refresh and no run failure', async () => {
    const message = 'Your saved advanced settings changed after this summary was shown. Nothing was started; review the updated summary and start again.'
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/schema-revisions?')) return response({ revisions: [] })
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url === '/api/batch-extractions' && init?.method === 'POST')
        return new Response(JSON.stringify({ error: { code: 'method_changed', message } }), {
          status: 409, headers: { 'content-type': 'application/json' },
        })
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
        return response({
          revision: {
            schemaRevisionId, extractionSchemaId: batch.extractionSchemaId, revisionNumber: 1, origin: 'researcher-edit',
            createdAt: '2026-08-14T10:00:00.000Z', recordDescription: 'One place record.',
            recordScope: 'document',
            schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
          },
        })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    saved.refresh.mockClear()
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findByLabelText('Extraction Template fields')
    expect(screen.getByText(`Saved advanced settings: ${DEFAULTS_HEADLINE}`)).toBeInTheDocument()
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))

    const refusal = await screen.findByText(message, { exact: false })
    expect(refusal).toHaveAttribute('role', 'alert')
    expect(screen.queryByText(/could not be opened/)).toBeNull()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh summary' }))
    expect(saved.refresh).toHaveBeenCalledOnce()
    expect(screen.queryByText(message, { exact: false })).not.toBeInTheDocument()
  })

  it.each([
    ['record_scope_mismatch', 409, 'This template uses one record per document. Refresh to run it.'],
    ['invalid_schema_revision', 422, 'Add at least one field to each group.'],
    ['invalid_extraction_method', 422, 'In Advanced, choose Full source, Plain text and Source labels.'],
  ] as const)('shows corrective guidance for %s when starting a batch', async (code, status, message) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url === '/api/batch-extractions' && init?.method === 'POST')
        return new Response(JSON.stringify({ error: { code, message } }), {
          status, headers: { 'content-type': 'application/json' },
        })
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findByLabelText('Extraction Template fields')
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))

    expect(await screen.findByText(message, { exact: false })).toHaveAttribute('role', 'alert')
    expect(screen.queryByText(/could not be opened/)).toBeNull()
    if (status === 409) expect(screen.getByRole('button', { name: 'Refresh summary' })).toBeInTheDocument()
    else expect(screen.queryByRole('button', { name: 'Refresh summary' })).toBeNull()
  })

  it('waits for an Article or Catalog choice on a template that saved none, and saves it before the run', async () => {
    const help = 'One record per document: the whole document is described once, as a single record. Many records per document: each entry in the document (a row, an item, a person) becomes its own record.'
    const writes: Array<Record<string, unknown>> = []
    const posted: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/schema-revisions' && init?.method === 'POST') return appendChosenRevision(init, writes)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url === '/api/batch-extractions' && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)))
        return response({ batchExtraction: { ...batch, members: [] }, disposition: 'created' })
      }
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      const chosen = chosenSchemaRead(url, chosenRevision(null))
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findByLabelText('Extraction Template fields')
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)

    const strategy = screen.getByLabelText('Batch extraction strategy')
    await waitFor(() => expect(strategy).toBeEnabled())
    expect(strategy).toHaveValue('')
    expect(strategy).toHaveAccessibleDescription(help)
    expect(screen.queryByText(/Saved advanced settings/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run 1 Source Document' })).toBeDisabled()

    fireEvent.change(strategy, { target: { value: 'ARTICLE' } })
    await waitFor(() => expect(writes).toEqual([expect.objectContaining({ expectedRevisionNumber: 1, recordScope: 'document' })]))
    expect(strategy).toHaveValue('ARTICLE')
    expect(screen.queryByText(help)).not.toBeInTheDocument()
    fireEvent.click(await enabledRun('Run 1 Source Document'))
    await waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({ strategy: 'ARTICLE', schemaRevisionId: appendedRevisionId })
  })

  it.each(['retry', 'discard'])('refuses Run while the template scope save failed and lets the user %s', async decision => {
    const writes: Array<Record<string, unknown>> = []
    const posted: Array<Record<string, unknown>> = []
    let failNextWrite = true
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/schema-revisions' && init?.method === 'POST') {
        if (failNextWrite) {
          failNextWrite = false
          return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'The database is unavailable.' } }), {
            status: 503, headers: { 'content-type': 'application/json' },
          })
        }
        return appendChosenRevision(init, writes)
      }
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url === '/api/batch-extractions' && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)))
        return response({ batchExtraction: { ...batch, members: [] }, disposition: 'created' })
      }
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      const chosen = chosenSchemaRead(url, chosenRevision(null))
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findByLabelText('Extraction Template fields')
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    const strategy = screen.getByLabelText('Batch extraction strategy')
    await waitFor(() => expect(strategy).toBeEnabled())

    fireEvent.change(strategy, { target: { value: 'CATALOG' } })
    // The Batch's own notice is the one alert, with the one Retry; the schema panel's footer says it as status text.
    expect(await screen.findByRole('alert')).toHaveTextContent('The database is unavailable.')
    expect(screen.getByLabelText('Extraction Template')).toBeDisabled()
    expect(
      within(screen.getByLabelText('Extraction Template fields')).getAllByRole('status')
        .some((status) => /^Not saved: .*The database is unavailable\.$/.test(status.textContent ?? '')),
    ).toBe(true)
    expect(strategy).toHaveValue('CATALOG')
    expect(screen.getByRole('button', { name: 'Run 1 Source Document' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /Back to history/ }))
    if (decision === 'discard') {
      fireEvent.click(screen.getByRole('button', { name: 'Discard unsaved changes' }))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(strategy).not.toHaveValue('CATALOG')
      fireEvent.click(screen.getByRole('button', { name: /Back to history/ }))
      expect(strategy).not.toBeInTheDocument()
      expect(writes).toEqual([])
      return
    }
    fireEvent.click(screen.getByRole('button', { name: 'Return to editor' }))
    expect(strategy).toHaveValue('CATALOG')
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }))
    await waitFor(() => expect(writes).toEqual([expect.objectContaining({ expectedRevisionNumber: 1, recordScope: 'records' })]))
    await waitFor(() => expect(screen.getByLabelText('Extraction Template')).toBeEnabled())
    fireEvent.click(await enabledRun('Run 1 Source Document'))
    await waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({ strategy: 'CATALOG', schemaRevisionId: appendedRevisionId })
    expect(screen.queryAllByRole('alert')).toHaveLength(0)
  })

  it('with the unified Catalog enabled, a Catalog batch submits the same unified method as a single run', async () => {
    const posted: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/schema-revisions?')) return response({ revisions: [] })
      if (url === '/api/schema-revisions' && init?.method === 'POST') return appendChosenRevision(init)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
      if (url === '/api/batch-extractions' && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)))
        return new Response(JSON.stringify({ error: { code: 'method_changed', message: 'Stale.' } }), {
          status: 409, headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
        return response({
          revision: {
            schemaRevisionId, extractionSchemaId: batch.extractionSchemaId, revisionNumber: 1, origin: 'researcher-edit',
            createdAt: '2026-08-14T10:00:00.000Z', recordDescription: 'One place record.',
            recordScope: 'document',
            schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
          },
        })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    }))
    saved.state = { status: 'ready', config: saved.config(), }
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await screen.findByLabelText('Extraction Template fields')
    await waitFor(() => expect(screen.getByLabelText('Batch extraction strategy')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Batch extraction strategy'), { target: { value: 'CATALOG' } })
    expect(await screen.findByText('Saved advanced settings: Many records per document, defaults version 12')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))
    await waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({ strategy: 'CATALOG', method: { models: null, settings: { unified: { defaults: 12 } } } })
  })


  it('opens a published member result in the document workspace', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response({
        batchExtractions: [{ ...batch, members: [publishedMember(batch.members[0]), batch.members[1]] }],
      })),
    )
    const onNavigate = renderPanel()

    await screen.findByText('1 completed · 1 stopped')
    fireEvent.click(screen.getByRole('button', { name: /Places/ }))
    fireEvent.click(screen.getByRole('button', { name: /Failed.pdf/ }))
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'document',
      projectContextId,
      sourceDocumentId: failedDocumentId,
      extractionId,
      // The document offers its way back to this Batch Extraction and the pilot round's next member.
      fromBatchExtractionId: batchExtractionId,
    })
  })

  it('never labels a completed member without saved values as reviewed', async () => {
    const reviewedEmptyBatch = {
      ...batch,
      members: [publishedMember(batch.members[0], { reviewable: false })],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response({ batchExtractions: [reviewedEmptyBatch] })),
    )
    renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: /Places/ }))

    expect(screen.queryByText('Reviewed')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Failed.pdf/ }),
    ).toHaveTextContent('Completed')
  })

  it('opens at most one server-owned batch and does not cancel it on unmount', async () => {
    let resolveOpen!: (value: Response) => void
    const openPending = new Promise<Response>((resolve) => {
      resolveOpen = resolve
    })
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return openPending
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    const run = await enabledRun('Run 1 Source Document')
    fireEvent.click(run)
    fireEvent.click(run)

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/batch-extractions',
        expect.objectContaining({ method: 'POST' }),
      ),
    )
    expect(
      fetch.mock.calls.filter(
        ([url, init]) =>
          url === '/api/batch-extractions' && init?.method === 'POST',
      ),
    ).toHaveLength(1)
    const batchRequest = fetch.mock.calls.find(
      ([url, init]) =>
        url === '/api/batch-extractions' && init?.method === 'POST',
    )
    expect(batchRequest?.[1]?.signal).toBeUndefined()
    expect(
      fetch.mock.calls.some(
        ([url, init]) => url === '/api/extractions' && init?.method === 'POST',
      ),
    ).toBe(false)
    cleanup()
    resolveOpen(
      response({
        batchExtraction: { ...batch, members: [] },
        disposition: 'created',
      }),
    )
    const body = JSON.parse(
      String(
        fetch.mock.calls.find(
          ([url, init]) =>
            url === '/api/batch-extractions' && init?.method === 'POST',
        )?.[1]?.body,
      ),
    )
    expect(body).not.toHaveProperty('id')
  })

  it('saves Catalog as the chosen template\'s record scope and opens the Batch Extraction with it', async () => {
    const writes: Array<Record<string, unknown>> = []
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/schema-revisions' && init?.method === 'POST')
          return appendChosenRevision(init, writes)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({
            batchExtraction: { ...batch, strategy: 'CATALOG', members: [] },
            disposition: 'created',
          })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    // Saved Article settings are the other strategy's: a Catalog batch submits only its generic limits.
    saved.state = {
      status: 'ready',
      config: saved.config({
        extractionModels: { fields: 'instruct' },
        extractionSettings: { catalog: { unified: { input_tokens: 30_000 } } },
      }),
    }
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    // The select shows the chosen revision's saved scope; choosing Catalog appends a revision that names it.
    await screen.findByLabelText('Extraction Template fields')
    const strategySelect = screen.getByLabelText('Batch extraction strategy')
    await waitFor(() => expect(strategySelect).toHaveValue('ARTICLE'))
    await waitFor(() => expect(strategySelect).toBeEnabled())
    fireEvent.change(strategySelect, { target: { value: 'CATALOG' } })
    await waitFor(() => expect(writes).toEqual([expect.objectContaining({ expectedRevisionNumber: 1, recordScope: 'records' })]))
    expect(strategySelect).toHaveValue('CATALOG')
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/batch-extractions',
        expect.objectContaining({ method: 'POST' }),
      ),
    )
    const body = JSON.parse(
      String(
        fetch.mock.calls.find(
          ([url, init]) =>
            url === '/api/batch-extractions' && init?.method === 'POST',
        )?.[1]?.body,
      ),
    )
    expect(body).toEqual(
      expect.objectContaining({
        strategy: 'CATALOG',
        schemaRevisionId: appendedRevisionId,
        method: { models: { fields: 'instruct' }, settings: { unified: { defaults: 12, input_tokens: 30_000, entry_version: 13, document_links: 'lexical' } } },
      }),
    )
  })

  it('starts nothing until the saved method is read: Run and Run again wait for it', async () => {
    const posted: string[] = []
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === 'POST') posted.push(url)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [batch] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({ revision: chosenRevision() })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    saved.state = { status: 'loading' }
    renderPanel(vi.fn(), batchExtractionId)

    expect(await screen.findByRole('button', { name: 'Run again' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Back to history/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Custom Batch Extraction' }))
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    await waitFor(() => expect(screen.getByLabelText('Extraction Template')).toHaveValue(batch.extractionSchemaId))
    // The chosen schema's fields render above the sources once read; its saved scope is the strategy.
    await waitFor(() => expect(screen.getByLabelText('Batch extraction strategy')).toHaveValue('ARTICLE'))
    const failedDocument = () => screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!
    fireEvent.click(failedDocument())
    expect(screen.getByRole('button', { name: 'Run 1 Source Document' })).toBeDisabled()

    // Once it is read, a selection can start.
    saved.state = { status: 'ready', config: saved.config() }
    fireEvent.click(failedDocument())
    expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeEnabled()
    expect(posted).toEqual([])
  })

  it('keeps an opened batch when the initial history read resolves later', async () => {
    let resolveHistory!: (value: Response) => void
    const history = new Promise<Response>((resolve) => {
      resolveHistory = resolve
    })
    const openedBatch = { ...batch, members: [batch.members[0]] }
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?')) return history
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({
            batchExtraction: openedBatch,
            disposition: 'created',
          })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))

    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            url === '/api/batch-extractions' && init?.method === 'POST',
        ),
      ).toBe(true),
    )
    await screen.findByRole('button', { name: /Places/ })

    resolveHistory(response({ batchExtractions: [] }))
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Places/ }),
      ).toBeInTheDocument(),
    )
    expect(
      screen.queryByText('No Batch Extractions yet.'),
    ).not.toBeInTheDocument()
  })

  it('keeps member execution behind the batch request and renders its terminal response', async () => {
    const completedBatch = {
      ...batch,
      members: [publishedMember(batch.members[0], { reviewable: false })],
    }
    let admitted = false
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: admitted ? [completedBatch] : [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST') {
          admitted = true
          return response({
            batchExtraction: completedBatch,
            disposition: 'created',
          })
        }
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))
    await screen.findByText('1 completed')
    fireEvent.click(screen.getByRole('button', { name: /Places/ }))

    expect(
      screen.getByRole('button', { name: /Failed.pdf/ }),
    ).toHaveTextContent('Completed')
    expect(
      fetch.mock.calls.some(
        ([url, init]) => url === '/api/extractions' && init?.method === 'POST',
      ),
    ).toBe(false)
  })

  it('resumes a matching running batch without forcing a duplicate', async () => {
    const confirm = vi.fn(() => true)
    vi.stubGlobal('confirm', confirm)
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({
            batchExtraction: { ...batch, members: [] },
            disposition: 'replayed',
          })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))

    await waitFor(() =>
      expect(
        fetch.mock.calls.filter(
          ([url, init]) =>
            url === '/api/batch-extractions' && init?.method === 'POST',
        ),
      ).toHaveLength(1),
    )
    expect(confirm).not.toHaveBeenCalled()
    const body = JSON.parse(
      String(
        fetch.mock.calls.find(
          ([url, init]) =>
            url === '/api/batch-extractions' && init?.method === 'POST',
        )?.[1]?.body,
      ),
    )
    expect(body).not.toHaveProperty('force')
  })

  it('leaves failed-member retry to the server-owned batch request', async () => {
    const retried = {
      ...batch,
      members: [
        publishedMember(batch.members[0], {
          extractionId: '51000000-0000-4000-8006-000000000003',
          reviewable: false,
        }),
        batch.members[1],
      ],
    }
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({
            batchExtraction: retried,
            disposition: 'created',
          })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(screen.getByText('Failed.pdf').closest('label')!.querySelector('input')!)
    fireEvent.click(await enabledRun('Run 1 Source Document'))

    await screen.findByText('1 completed · 1 stopped')
    expect(
      fetch.mock.calls.some(
        ([url, init]) => url === '/api/extractions' && init?.method === 'POST',
      ),
    ).toBe(false)
  })


  it('opens the routed Batch Extraction without a click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [batch] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({ revision: chosenRevision() })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel(vi.fn(), batchExtractionId)

    const members = await screen.findByRole('list', {
      name: 'Batch Extraction members',
    })
    expect(within(members).getByText('Cancelled.pdf')).toBeInTheDocument()
    // Leaving the batch returns to the history it was routed away from.
    fireEvent.click(screen.getByRole('button', { name: /Back to history/ }))
    expect(
      await screen.findByText('Places · Template Revision 1'),
    ).toBeInTheDocument()
  })

  it('says an unchanged selection reopened the Batch Extraction it already has', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({ batchExtraction: batch, disposition: 'replayed' })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel()

    fireEvent.click(
      screen.getByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(await enabledRun('Run 2 Source Documents'))

    // The schema panel's footer is a status region too.
    expect(await screen.findByText(/already been run/)).toHaveAttribute('role', 'status')
  })

  it('reopens an older replay without changing durable newest-first history order', async () => {
    const newer = {
      ...batch,
      batchExtractionId: '51000000-0000-4000-8007-000000000009',
      // Even if clocks disagree, replaying the older entry must leave it below this one.
      createdAt: '2026-08-13T11:42:00.000Z',
    }
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [newer, batch] })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({ batchExtraction: batch, disposition: 'replayed' })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({ revision: chosenRevision() })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    const onNavigate = renderPanel()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Custom Batch Extraction' }),
    )
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    fireEvent.click(await enabledRun('Run 2 Source Documents'))

    // The schema panel's footer is a status region too.
    expect(await screen.findByText(/already been run/)).toHaveAttribute('role', 'status')
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ batchExtractionId }),
    )
    expect(
      await screen.findByRole('list', { name: 'Batch Extraction members' }),
    ).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /Back to history/ }))
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll('time')).map((time) =>
          time.getAttribute('datetime'),
        ),
      ).toEqual([newer.createdAt, batch.createdAt]),
    )
    expect(
      fetch.mock.calls.filter(
        ([url, init]) =>
          url === '/api/batch-extractions' && init?.method === 'POST',
      ),
    ).toHaveLength(1)
  })

  it('Run again shows the saved settings it submits; a method_changed refusal is shown there with a refresh', async () => {
    const message = 'Your saved advanced settings changed after this summary was shown. Nothing was started; review the updated summary and start again.'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [batch] })
      if (url === '/api/batch-extractions' && init?.method === 'POST')
        return new Response(JSON.stringify({ error: { code: 'method_changed', message } }), {
          status: 409, headers: { 'content-type': 'application/json' },
        })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: chosenRevision() })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    }))
    saved.refresh.mockClear()
    renderPanel(vi.fn(), batchExtractionId)

    const rerun = await screen.findByRole('button', { name: 'Run again' })
    expect(screen.getByText(`Saved advanced settings: ${DEFAULTS_HEADLINE}`)).toBeInTheDocument()
    fireEvent.click(rerun)
    expect(await screen.findByText(message, { exact: false })).toHaveAttribute('role', 'alert')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh summary' }))
    expect(saved.refresh).toHaveBeenCalledOnce()
    expect(screen.queryByText(message, { exact: false })).not.toBeInTheDocument()
  })

  it('explains a pinned Template Revision failure and retries its Run again scope check', async () => {
    let revisionReads = 0
    const failure = 'The pinned Template Revision could not be read.'
    const refusal = 'Template Revision 1 is saved as many records per document, so this Batch Extraction cannot run again as one record per document. Start a New Batch Extraction with the template and choose one record or many per document there.'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [batch] })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) {
        revisionReads += 1
        if (revisionReads === 1) throw new Error(failure)
        return response({ revision: chosenRevision('records') })
      }
      if (url.startsWith('/api/schema-revisions?')) return response({ revisions: [] })
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel(vi.fn(), batchExtractionId)

    expect(await screen.findByRole('alert')).toHaveTextContent(failure)
    expect(revisionReads).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry Template Revision' }))

    const rerun = screen.getByRole('button', { name: 'Run again' })
    await waitFor(() => expect(rerun).toHaveAccessibleDescription(refusal))
    expect(rerun).toBeDisabled()
    expect(revisionReads).toBe(2)
    expect(screen.queryByText(failure)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry Template Revision' })).not.toBeInTheDocument()
  })

  it.each([
    ['its revision does not say whether each document holds one record or many', chosenRevision(null), null,
      'Template Revision 1 does not say whether each document holds one record or many, so this Batch Extraction cannot run again as one record per document. Start a New Batch Extraction with the template and choose one record or many per document there.'],
    ['its revision is saved as the other strategy', chosenRevision('records'), null,
      'Template Revision 1 is saved as many records per document, so this Batch Extraction cannot run again as one record per document. Start a New Batch Extraction with the template and choose one record or many per document there.'],
    ['a later save replaced its revision', chosenRevision(), appendedRevisionId,
      'Template Revision 1 is no longer the current revision of Places, so this Batch Extraction cannot run again. Start a New Batch Extraction with the template instead.'],
  ])('does not offer Run again when %s, and says to start a new Batch Extraction', async (_case, revision, current, message) => {
    const posted: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') posted.push(url)
      if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [batch] })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision })
      if (url.startsWith('/api/schema-revisions?'))
        return response({ revisions: current === null ? [] : [{
          schemaRevisionId: current, extractionSchemaId: batch.extractionSchemaId, revisionNumber: 2,
          origin: 'researcher-edit', createdAt: '2026-08-14T10:01:00.000Z', recordScope: 'records', summary: 'place',
        }] })
      throw new Error(`Unexpected request: ${url}`)
    }))
    renderPanel(vi.fn(), batchExtractionId)

    const rerun = await screen.findByRole('button', { name: 'Run again' })
    await waitFor(() => expect(rerun).toHaveAccessibleDescription(message))
    expect(rerun).toBeDisabled()
    fireEvent.click(rerun)
    expect(posted).toEqual([])
  })

  it('runs the open Batch Extraction selection again as its own Batch Extraction', async () => {
    const reran = {
      ...batch,
      batchExtractionId: '51000000-0000-4000-8007-000000000002',
      createdAt: '2026-08-14T11:00:00.000Z',
      executionStatus: 'QUEUED' as const,
      members: batch.members.map((member) => ({
        ...member,
        executionStatus: 'QUEUED' as const,
      })),
    }
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?'))
          return response({ batchExtractions: [batch] })
        if (url === '/api/batch-extractions' && init?.method === 'POST')
          return response({ batchExtraction: reran, disposition: 'created' })
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
          return response({ revision: chosenRevision() })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      },
    )
    vi.stubGlobal('fetch', fetch)
    const onNavigate = renderPanel(vi.fn(), batchExtractionId)

    fireEvent.click(await screen.findByRole('button', { name: 'Run again' }))

    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith({
        kind: 'project',
        projectContextId,
        tab: 'extractions',
        batchExtractionId: reran.batchExtractionId,
      }),
    )
    // The stored Batch Extraction is immutable research state, so running the
    // same selection again must ask for a fresh one rather than reopen it.
    expect(
      JSON.parse(
        String(
          fetch.mock.calls.find(
            ([url, init]) =>
              url === '/api/batch-extractions' && init?.method === 'POST',
          )?.[1]?.body,
        ),
      ),
    ).toEqual({
      projectContextId,
      schemaRevisionId,
      strategy: 'ARTICLE',
      sourceDocumentIds: [failedDocumentId, cancelledDocumentId],
      force: true,
      method: SERVICE_DEFAULTS,
    })
  })

  it('shows a stale cross-account Batch Extraction as missing only after the scoped list is read', async () => {
    const listed = Promise.withResolvers<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?')) return listed.promise
        if (url.startsWith('/api/batch-schema-suggestions?'))
          return response({ batchSchemaSuggestions: [] })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )
    renderPanel(vi.fn(), '51000000-0000-4000-8007-000000000009')

    // Unread is not missing: the batch is unknown until the list answers.
    expect(
      await screen.findByText('Loading Batch Extractions…'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('That Batch Extraction is no longer listed.'),
    ).not.toBeInTheDocument()

    listed.resolve(response({ batchExtractions: [batch] }))

    expect(
      await screen.findByText('That Batch Extraction is no longer listed.'),
    ).toBeInTheDocument()
  })

  describe('suggested fields', () => {
    const savedSchema = {
      extractionSchemaId: '51000000-0000-4000-8003-000000000009',
      schemaRevisionId: '51000000-0000-4000-8004-000000000009',
    }
    /** Revision 1 of the schema a suggestion is saved as: its fields, no Article/Catalog scope, unstabilised. */
    const savedRevision = (overrides: Record<string, unknown> = {}) => ({
      ...savedSchema,
      revisionNumber: 1,
      origin: 'suggestion',
      createdAt: '2026-08-15T10:01:00.000Z',
      recordDescription: suggestedDefinition.recordDescription,
      recordScope: null,
      stabilisedAt: null,
      schemaNodes: suggestedDefinition.schemaNodes,
      ...overrides,
    })
    type Suggestion = ReturnType<typeof readySuggestion>

    /**
     * A stand-in server: lists the suggestions, saves the listed one as an Extraction Schema on apply (idempotently),
     * then lists and reads that schema like any other and appends its revisions. `other` answers anything else.
     */
    function suggestionServer(
      initial: Suggestion[],
      other: (url: string, init: RequestInit | undefined, server: { suggestions: Suggestion[] }) => Response | Promise<Response> | undefined = () => undefined,
    ) {
      const server = { suggestions: initial, applies: 0, appends: [] as Array<Record<string, unknown>> }
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
        if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: server.suggestions })
        if (url.startsWith(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/apply?`) && init?.method === 'POST') {
          server.applies += 1
          server.suggestions = server.suggestions.map((suggestion) => ({ ...suggestion, savedSchema }))
          return response({ batchSchemaSuggestion: server.suggestions[0] })
        }
        if (url.startsWith('/api/extraction-schemas?'))
          return response({
            extractionSchemas: server.suggestions.some((suggestion) => suggestion.savedSchema)
              ? [{
                  extractionSchemaId: savedSchema.extractionSchemaId,
                  name: 'Suggested fields',
                  createdAt: '2026-08-15T10:01:00.000Z',
                  currentRevision: { schemaRevisionId: savedSchema.schemaRevisionId, revisionNumber: 1, origin: 'suggestion', createdAt: '2026-08-15T10:01:00.000Z' },
                }]
              : [],
          })
        if (url.startsWith(`/api/schema-revisions/${savedSchema.schemaRevisionId}?`)) return response({ revision: savedRevision() })
        if (url.startsWith('/api/schema-revisions?')) return response({ revisions: [] })
        if (url === '/api/schema-revisions' && init?.method === 'POST') {
          const request = JSON.parse(String(init.body)) as Record<string, unknown>
          server.appends.push(request)
          return response({
            revision: savedRevision({
              schemaRevisionId: appendedRevisionId,
              revisionNumber: 2,
              recordDescription: request.recordDescription,
              schemaNodes: request.schemaNodes,
              recordScope: request.recordScope ?? null,
            }),
          })
        }
        const answer = await other(url, init, server)
        if (answer) return answer
        throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`)
      })
      vi.stubGlobal('fetch', fetch)
      return { fetch, server }
    }

    it('keeps common fields disabled without a displayed Template model', async () => {
      saved.state = { status: 'ready', config: saved.config({ routes: { interaction: null, schemaSuggestion: null } }) }
      suggestionServer([])
      renderPanel()
      const suggested = await openSuggestedFields()
      expect(within(suggested).getByRole('button', { name: 'Suggest common fields' })).toBeDisabled()
      expect(within(suggested).getByText(/Choose a Template model/)).toBeVisible()
    })

    it('shows and binds both recipients before sending from the embedded template editor', async () => {
      const received: unknown[] = []
      suggestionServer([readySuggestion()], (url, init) => {
        if (!url.endsWith('/edit_schema')) return undefined
        received.push((init?.body as FormData).get('expected_models'))
        return response({ status: 'refused', message: 'No change.' })
      })
      renderPanel()
      await openSuggestedFields()
      const fields = within(await screen.findByLabelText('Extraction Template fields'))
      expect(fields.getByText('Assistant · Local · assistant-model (ollama)')).toBeVisible()
      expect(fields.getByText('Template · Local · template-model (ollama)')).toBeVisible()
      const composer = fields.getByPlaceholderText('Describe a change to the template…')
      fireEvent.change(composer, { target: { value: 'Add a city field' } })
      fireEvent.keyDown(composer, { key: 'Enter' })
      await waitFor(() => expect(received).toEqual([chatRecipients(saved.config()).binding]))
    })

    it('saves a settled suggestion once as an ordinary template, opens its editor, and runs the revision Run saved', async () => {
      const { fetch, server } = suggestionServer([readySuggestion()], (url, init) =>
        url === '/api/batch-extractions' && init?.method === 'POST'
          ? response({ batchExtraction: { ...batch, schemaRevisionId: appendedRevisionId }, disposition: 'created' })
          : undefined)
      renderPanel()
      await openSuggestedFields()

      const fields = await screen.findByLabelText('Extraction Template fields')
      expect(await within(fields).findByText('place')).toBeVisible()
      expect(screen.getByLabelText('Extraction Template')).toHaveValue(savedSchema.extractionSchemaId)
      expect(within(screen.getByLabelText('Extraction Template')).getByRole('option', { name: 'Suggested fields · Template Revision 1' })).toBeInTheDocument()
      // Revision 1 declares no scope: the researcher chooses, which appends revision 2 with it.
      expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeDisabled()
      expect(screen.getByText('Choose whether each document holds one record or many.')).toBeVisible()
      fireEvent.change(screen.getByLabelText('Batch extraction strategy'), { target: { value: 'ARTICLE' } })
      await waitFor(() => expect(server.appends).toEqual([expect.objectContaining({ expectedRevisionNumber: 1, recordScope: 'document' })]))

      fireEvent.click(await enabledRun('Run 2 Source Documents'))
      await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/batch-extractions', expect.objectContaining({ method: 'POST' })))
      const opened = JSON.parse(String(fetch.mock.calls.find(([url, init]) => url === '/api/batch-extractions' && init?.method === 'POST')?.[1]?.body))
      expect(opened).toMatchObject({ schemaRevisionId: appendedRevisionId, strategy: 'ARTICLE' })
      // Re-renders and rereads never saved it again.
      expect(server.applies).toBe(1)
    })

    it('a result that settles while the preparation is open is saved then; a running attempt offers Stop', async () => {
      const { fetch, server } = suggestionServer([readySuggestion({ executionStatus: 'RUNNING', phase: null, proposal: null })], (url, init, current) => {
        if (url.startsWith(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/stop?`) && init?.method === 'POST') {
          current.suggestions = [readySuggestion({ executionStatus: 'FAILED', phase: null, proposal: null, failure: { code: 'interrupted', message: 'Stopped.' } })]
          return response({ batchSchemaSuggestion: current.suggestions[0] })
        }
        return undefined
      })
      renderPanel()
      const suggested = await openSuggestedFields()
      expect(within(suggested).getByText('Suggesting common fields…')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeDisabled()
      expect(screen.getByText('Get the suggested fields ready first.')).toBeVisible()
      fireEvent.click(within(suggested).getByRole('button', { name: 'Stop' }))
      expect(await within(suggested).findByText('Stopped.')).toBeVisible()
      expect(within(suggested).getByRole('button', { name: 'Try again' })).toBeEnabled()
      expect(server.applies).toBe(0)

      // Another tab's retry settles; the next read finds it ready and saves it.
      server.suggestions = [readySuggestion({ attempt: 2 })]
      fireEvent(window, new Event('focus'))
      expect(await within(await screen.findByLabelText('Extraction Template fields')).findByText('place')).toBeVisible()
      expect(server.applies).toBe(1)
      expect(fetch.mock.calls.filter(([url]) => String(url).includes('/apply?'))).toHaveLength(1)
    })

    it('a failed save says why and Try again saves it', async () => {
      let refuse = true
      const { server } = suggestionServer([readySuggestion()])
      // The first save is refused before it reaches the server.
      const fetch = vi.mocked(globalThis.fetch)
      const serve = fetch.getMockImplementation()!
      fetch.mockImplementation(async (input, init) => {
        const url = String(input)
        if (refuse && url.includes('/apply?')) {
          refuse = false
          return Response.json({ error: { code: 'persistence_unavailable', message: 'Storage is unavailable.' } }, { status: 503 })
        }
        return serve(input, init)
      })
      renderPanel()
      const suggested = await openSuggestedFields()
      expect(await within(suggested).findByText('Storage is unavailable.')).toBeVisible()
      expect(server.applies).toBe(0)
      fireEvent.click(within(suggested).getByRole('button', { name: 'Try again' }))
      expect(await within(await screen.findByLabelText('Extraction Template fields')).findByText('place')).toBeVisible()
      expect(server.applies).toBe(1)
    })

    it('a model_key_required failure resends this browser\'s keys once, and Try again posts the next expected attempt', async () => {
      const account = '10000000-0000-4000-8000-000000000001'
      saveModelKey(
        account,
        { id: '11111111-1111-4111-8111-111111111111', provider: 'openai-compatible', baseUrl: 'https://a.example/v1' },
        'sk-test-batch-suggestion',
      )
      setModelKeyAccount(account)
      const resends = vi.fn()
      subscribeToModelKeyResend(resends)
      const keyless = readySuggestion({
        executionStatus: 'FAILED',
        phase: null,
        proposal: null,
        failure: { code: 'model_key_required', message: 'Studio does not hold the key for this Model Connection.' },
      })
      const requests: Array<{ request: string; body?: unknown }> = []
      suggestionServer([keyless], (url, init, server) => {
        if (url === '/api/model-keys' && init?.method === 'PUT') {
          requests.push({ request: 'PUT /api/model-keys' })
          return response({ accepted: [] })
        }
        if (url.startsWith(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/retry?`) && init?.method === 'POST') {
          requests.push({ request: 'POST retry', body: JSON.parse(String(init.body)) })
          server.suggestions = [{ ...keyless, attempt: 2, executionStatus: 'QUEUED', failure: null }]
          return response({ batchSchemaSuggestion: server.suggestions[0] })
        }
        return undefined
      })
      renderPanel()

      const suggested = await openSuggestedFields()
      expect(within(suggested).getByText('Model key not available')).toBeVisible()
      await waitFor(() => expect(resends).toHaveBeenCalledOnce())

      fireEvent.click(within(suggested).getByRole('button', { name: 'Try again' }))
      await waitFor(() =>
        expect(requests).toEqual([
          { request: 'PUT /api/model-keys' },
          { request: 'POST retry', body: { expectedAttempt: 1, expectedModels: chatRecipients(saved.config()).binding } },
        ]),
      )
      expect(await screen.findByText('Suggesting common fields…')).toBeVisible()
      // Every reread of the failed attempt, and the retry's answer, left it at one resend.
      expect(resends).toHaveBeenCalledOnce()
    })

    it('says beside the saved template which Source Document was suggested from excerpts or left out', async () => {
      suggestionServer([readySuggestion({
        sourceCoverage: [
          {
            sourceDocumentId: failedDocumentId,
            sourceCoverage: { complete: false, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] },
            combined: true,
          },
          { sourceDocumentId: cancelledDocumentId, sourceCoverage: { complete: true }, combined: false },
        ],
      })])
      renderPanel()
      await openSuggestedFields()

      await screen.findByLabelText('Extraction Template fields')
      expect(
        await screen.findByText('Failed.pdf: Suggested from excerpts: the middle of page 1 was not read (4,040 of 50,040 characters).'),
      ).toBeVisible()
      expect(
        screen.getByText('Cancelled.pdf: Left out of the common fields: the selected suggestions together were too long to combine in one request.'),
      ).toBeVisible()
    })

    it('declares excerpted sources beside a heterogeneous outcome, which saves nothing', async () => {
      const { server } = suggestionServer([readySuggestion({
        phase: 'HETEROGENEOUS',
        proposal: null,
        sourceCoverage: [
          {
            sourceDocumentId: cancelledDocumentId,
            sourceCoverage: { complete: false, sourceCharacters: 60_000, omitted: [{ page: null, start: 23_000, end: 37_000 }] },
            combined: true,
          },
        ],
      })])
      renderPanel()

      const suggested = await openSuggestedFields()
      expect(await within(suggested).findByText(/No reliable common field set was found/)).toBeVisible()
      expect(
        within(suggested).getByText(
          'Cancelled.pdf: Suggested from excerpts: the middle of the source was not read (14,000 of 60,000 characters).',
        ),
      ).toBeVisible()
      expect(server.applies).toBe(0)
    })

    it('keeps an open field when leaving for history or another project section, then releases the guard after saving', async () => {
      const { server } = suggestionServer([readySuggestion({ savedSchema })])
      const templateExit = createTemplateExit()
      const navigate = vi.fn()
      render(<TemplateExit.Provider value={templateExit}><RoutedPanel onNavigate={navigate} /></TemplateExit.Provider>)
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      const fields = await screen.findByLabelText('Extraction Template fields')
      await screen.findByRole('button', { name: 'Suggest again from these Source Documents' })
      const edit = within(fields).getByRole('button', { name: 'Edit place' })
      await waitFor(() => expect(edit).toBeEnabled())
      fireEvent.click(edit)
      const input = await within(fields).findByPlaceholderText('field_name')
      fireEvent.change(input, { target: { value: 'location' } })
      const back = screen.getByRole('button', { name: /Back to history/ })
      fireEvent.click(back)
      expect(navigate).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog', { name: 'Template changes' })).toHaveTextContent('Save or cancel')
      fireEvent.click(screen.getByRole('button', { name: 'Return to editor' }))
      act(() => { expect(templateExit.canLeave()).toBe(false) })
      fireEvent.click(screen.getByRole('button', { name: 'Return to editor' }))
      expect(input).toHaveValue('location')
      fireEvent.click(within(fields).getByRole('button', { name: 'Save' }))
      fireEvent.click(back)
      expect(navigate).not.toHaveBeenCalled()
      await screen.findByText('Template saved. You can now leave.')
      fireEvent.click(screen.getByRole('button', { name: 'Return to editor' }))
      expect(server.appends).toMatchObject([{ schemaNodes: [{ name: 'location' }] }])
      expect(templateExit.canLeave()).toBe(true)
      fireEvent.click(back)
      expect(navigate).toHaveBeenCalledOnce()
      expect(fields).not.toBeInTheDocument()
    })

    it('keeps the preparation editor mounted through an open field and its autosave', async () => {
      const { server } = suggestionServer([readySuggestion({ savedSchema })])
      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      const fields = await screen.findByLabelText('Extraction Template fields')
      const selector = screen.getByLabelText('Extraction Template')
      const again = await screen.findByRole('button', { name: 'Suggest again from these Source Documents' })
      fireEvent.click(within(fields).getByRole('button', { name: 'Edit place' }))
      const input = within(fields).getByPlaceholderText('field_name')
      fireEvent.change(input, { target: { value: 'location' } })
      expect(selector).toBeDisabled()
      expect(again).toBeDisabled()
      fireEvent.change(selector, { target: { value: '__suggest_common_fields__' } })
      expect(input).toHaveValue('location')
      expect(input).toBeInTheDocument()
      fireEvent.click(within(fields).getByRole('button', { name: 'Save' }))
      expect(selector).toBeDisabled()
      expect(again).toBeDisabled()
      await waitFor(() => expect(selector).toBeEnabled(), SAVE_DEBOUNCE)
      expect(again).toBeEnabled()
      expect(server.appends).toMatchObject([{ schemaNodes: [{ name: 'location' }] }])
    })

    it('keeps a field opened while a suggestion retry is waiting for its reply', async () => {
      const pending = Promise.withResolvers<Response>()
      suggestionServer([readySuggestion({ savedSchema })], url => url.includes('/retry?') ? pending.promise : undefined)
      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      const fields = await screen.findByLabelText('Extraction Template fields')
      fireEvent.click(await screen.findByRole('button', { name: 'Suggest again from these Source Documents' }))
      fireEvent.click(within(fields).getByRole('button', { name: 'Edit place' }))
      const input = within(fields).getByPlaceholderText('field_name')
      fireEvent.change(input, { target: { value: 'location' } })
      await act(async () => pending.resolve(response({
        batchSchemaSuggestion: readySuggestion({ attempt: 2, executionStatus: 'QUEUED', phase: null }),
      })))
      expect(screen.getByLabelText('Extraction Template')).toHaveValue(savedSchema.extractionSchemaId)
      expect(input).toBeInTheDocument()
      expect(input).toHaveValue('location')
    })

    it('suggesting again from a saved template starts the next attempt and keeps that template', async () => {
      const { server } = suggestionServer([readySuggestion({ savedSchema })], (url, init, current) => {
        if (url.startsWith(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/retry?`) && init?.method === 'POST') {
          expect(JSON.parse(String(init.body))).toEqual({ expectedAttempt: 1, expectedModels: chatRecipients(saved.config()).binding })
          // A retry clears the pointer: its result will be saved as another schema.
          current.suggestions = [readySuggestion({ attempt: 2, executionStatus: 'QUEUED', phase: null, savedSchema: null })]
          return response({ batchSchemaSuggestion: current.suggestions[0] })
        }
        return undefined
      })
      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      await waitFor(() => expect(screen.getByLabelText('Extraction Template')).toHaveValue(savedSchema.extractionSchemaId))
      await screen.findByLabelText('Extraction Template fields')

      fireEvent.click(await screen.findByRole('button', { name: 'Suggest again from these Source Documents' }))
      const suggested = await screen.findByLabelText('Suggested common fields')
      expect(await within(suggested).findByText('Suggesting common fields…')).toBeVisible()
      expect(screen.getByLabelText('Extraction Template')).toHaveValue('__suggest_common_fields__')
      // The earlier template is still the researcher's to choose.
      expect(within(screen.getByLabelText('Extraction Template')).getByRole('option', { name: 'Suggested fields · Template Revision 1' })).toBeInTheDocument()
      expect(server.applies).toBe(0)
    })

    it('keeps a created suggestion when an older list response resolves last', async () => {
      const listedBody = Promise.withResolvers<unknown>()
      const listedStarted = Promise.withResolvers<void>()
      const { server } = suggestionServer([], (url, init, current) => {
        if (url !== '/api/batch-schema-suggestions' || init?.method !== 'POST') return undefined
        expect(JSON.parse(String(init.body)).expectedModels).toBe(chatRecipients(saved.config()).binding)
        current.suggestions = [readySuggestion({ executionStatus: 'QUEUED', phase: null, proposal: null })]
        return response({ batchSchemaSuggestion: current.suggestions[0] })
      })
      const fetch = vi.mocked(globalThis.fetch)
      const serve = fetch.getMockImplementation()!
      let reads = 0
      fetch.mockImplementation((input, init) => {
        // The preparation's first list read answers only after the suggestion was created.
        if (String(input).startsWith('/api/batch-schema-suggestions?') && reads++ === 0)
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: () => {
              listedStarted.resolve()
              return listedBody.promise
            },
          } as Response)
        return serve(input, init)
      })
      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
      await waitFor(() => expect(screen.getByLabelText('Extraction Template')).toBeEnabled())
      fireEvent.change(screen.getByLabelText('Extraction Template'), { target: { value: '__suggest_common_fields__' } })
      await act(async () => listedStarted.promise)
      expect(screen.getByText('Template · Local · template-model (ollama)')).toBeVisible()
      fireEvent.click(await screen.findByRole('button', { name: 'Suggest common fields' }))
      expect(await screen.findByText('Suggesting common fields…')).toBeVisible()

      await act(async () => {
        listedBody.resolve({ batchSchemaSuggestions: [] })
        await listedBody.promise
      })
      expect(screen.getByText('Suggesting common fields…')).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Suggest common fields' })).not.toBeInTheDocument()
      expect(server.applies).toBe(0)
    })

    it('gates a collection-scale selection: suggested fields start unstabilised', async () => {
      const many = Array.from({ length: PILOT_BATCH_SELECTION_LIMIT + 1 }, (_, index) => ({
        sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
        name: `Source ${index + 1}.pdf`,
        pageCount: 1,
      }))
      suggestionServer([readySuggestion({
        sources: many.map((document) => ({ sourceDocumentId: document.sourceDocumentId, sourceRepresentationRevisionId: document.sourceDocumentId.replace('-8001-', '-8002-') })),
      })])
      renderPanel(vi.fn(), null, many)
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(many.length))
      await waitFor(() => expect(screen.getByLabelText('Extraction Template')).toBeEnabled())
      fireEvent.change(screen.getByLabelText('Extraction Template'), { target: { value: '__suggest_common_fields__' } })

      await screen.findByLabelText('Extraction Template fields')
      expect(await screen.findByText(`Approve the template in the chat to run more than ${PILOT_BATCH_SELECTION_LIMIT} Source Documents.`)).toBeVisible()
      expect(screen.getByText(/isn't approved for batch extraction yet/)).toBeVisible()
      expect(screen.getByRole('button', { name: `Run ${many.length} Source Documents` })).toBeDisabled()
    })
  })

  it('reconciles a replay admitted in another tab after Back without reopening the preparation', async () => {
    const opened = Promise.withResolvers<Response>()
    const onNavigate = vi.fn()
    const first = { ...batch, batchExtractionId: '51000000-0000-4000-8007-000000000009',
      extractionSchemaName: 'Earlier selection', createdAt: '2026-08-15T10:42:00.000Z' }
    const refreshed = Promise.withResolvers<Response>()
    let admittedElsewhere = false
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?')) return admittedElsewhere ? refreshed.promise : response({ batchExtractions: [first] })
      if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
      if (url.startsWith('/api/extraction-schemas?'))
        return response({
          extractionSchemas: [{
            extractionSchemaId: batch.extractionSchemaId,
            name: 'Places',
            createdAt: '2026-08-14T10:00:00.000Z',
            currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
          }],
        })
      if (url === '/api/batch-extractions' && init?.method === 'POST') return opened.promise
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    renderPanel(onNavigate)
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    fireEvent.click(await enabledRun('Run 2 Source Documents'))
    expect(await screen.findByRole('button', { name: 'Opening… 2 Source Documents' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Back to history/ }))
    onNavigate.mockClear()

    admittedElsewhere = true
    await act(async () => opened.resolve(response({ batchExtraction: batch, disposition: 'replayed' })))
    const compare = screen.getByRole('button', { name: 'Compare batches' })
    expect(compare).toBeDisabled()
    fireEvent.click(compare)
    expect(onNavigate).not.toHaveBeenCalled()
    await act(async () => refreshed.resolve(response({ batchExtractions: [batch, first] })))
    expect(compare).toBeEnabled()
    await waitFor(() => expect(Array.from(document.querySelectorAll('time'), time => time.dateTime))
      .toEqual([batch.createdAt, first.createdAt]))
    // The history lists it; nothing navigated to it, and no notice speaks for a screen no longer shown.
    expect(await screen.findByRole('button', { name: /Places/ })).toBeVisible()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(screen.queryByText(/This selection had already been run/)).not.toBeInTheDocument()
  })

  it('offers no export while no member has produced a result', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/batch-extractions?'))
        return response({ batchExtractions: [batch] })
      if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`))
        return response({
          revision: {
            schemaRevisionId,
            extractionSchemaId: batch.extractionSchemaId,
            revisionNumber: 1,
            origin: 'researcher-edit',
            createdAt: '2026-08-14T10:00:00.000Z',
            stabilisedAt: null,
            recordDescription: 'One place record.',
            recordScope: 'document',
            schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
          },
        })
      if (url.startsWith('/api/batch-schema-suggestions?'))
        return response({ batchSchemaSuggestions: [] })
      const chosen = chosenSchemaRead(url)
      if (chosen) return chosen
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    fireEvent.click(await screen.findByText('Places · Template Revision 1'))
    await screen.findByRole('list', { name: 'Batch Extraction members' })

    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Review in grid' })).toBeDisabled()
    expect(
      fetch.mock.calls.some(([url]) =>
        String(url).includes('/durable'),
      ),
    ).toBe(false)
  })



})

const pilotSummary = (overrides: Record<string, unknown> = {}) => ({
  phase: 'approve' as const,
  extractionCount: 2,
  extractedSourceDocumentCount: 2,
  reviewedSourceDocumentCount: 1,
  staleSourceDocumentCount: 0,
  pendingExtractionSourceDocumentCount: 0,
  currentSchemaRevisionId: schemaRevisionId,
  schemaStabilised: false,
  currentSchemaRevisionReviewed: true,
  lastActivityAt: '2026-08-14T11:00:00.000Z',
  runningBatch: null,
  ...overrides,
})

const reviewed = { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-08-14T11:00:00.000Z', schemaRevisionId }

it('leaves approving a reviewed pilot to the workflow bar: the history offers no second way forward', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/batch-extractions?')) return response({
      batchExtractions: [{ ...batch, members: batch.members.map((member) => publishedMember(member, { currentReview: reviewed })) }],
    })
    if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
    throw new Error(`Unexpected request: ${url}`)
  }))
  render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
    openBatchExtractionId={null} pilotSchemaRevisionId={null} summary={pilotSummary()}
    onNavigate={() => {}} />)

  await screen.findByRole('button', { name: /Places · Template Revision 1/ })
  expect(screen.queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Pilot Extraction' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Custom Batch Extraction' })).toBeEnabled()
})

it('the workflow bar\'s batch step opens the collection run on the approved Current Template Revision', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
    if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
    if (url.startsWith('/api/extraction-schemas?')) return response({
      extractionSchemas: [{
        extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
        currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
      }],
    })
    const chosen = chosenSchemaRead(url, { ...chosenRevision(), stabilisedAt: '2026-08-14T12:00:00.000Z' })
    if (chosen) return chosen
    throw new Error(`Unexpected request: ${url}`)
  }))
  const onGuidedRequestHandled = vi.fn()
  render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
    openBatchExtractionId={null} pilotSchemaRevisionId={null}
    summary={pilotSummary({ phase: 'batch', schemaStabilised: true, pendingExtractionSourceDocumentCount: 2 })}
    guidedRequest="batch" onGuidedRequestHandled={onGuidedRequestHandled} onNavigate={() => {}} />)

  expect(await screen.findByText(/This template is approved for batch extraction/)).toBeVisible()
  expect(onGuidedRequestHandled).toHaveBeenCalledOnce()
  expect(screen.getByText('2 selected')).toBeInTheDocument()
  expect(screen.getByLabelText('Extraction Template')).toBeDisabled()
  expect(screen.queryByRole('option', { name: 'Suggest fields from selected sources' })).not.toBeInTheDocument()
  await enabledRun('Run 2 Source Documents')
})

it.each([false, true])('preselects only uncovered PDFs using current source and producing revision (coverage supplied: %s)', async (explicit) => {
  // With explicit coverage a prior finalized result on the second document
  // wins over the page's nominal completion and an obsolete source reading.
  const coveredSourceRevisions = explicit ? [
    { sourceDocumentId: cancelledDocumentId, schemaRevisionId, sourceRepresentationRevisionId: batch.members[1]!.sourceRepresentationRevisionId },
    { sourceDocumentId: failedDocumentId, schemaRevisionId, sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000003' },
    { sourceDocumentId: failedDocumentId, schemaRevisionId: '51000000-0000-4000-8002-000000000004', sourceRepresentationRevisionId: batch.members[0]!.sourceRepresentationRevisionId },
  ] : undefined
  const done = { ...batch, trial: false, members: [{ ...batch.members[0]!, executionStatus: 'COMPLETED' as const, completed: true, reviewable: true }, batch.members[1]!] }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [done], coveredSourceRevisions })
    if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
    if (url.startsWith('/api/extraction-schemas?')) return response({
      extractionSchemas: [{
        extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: '2026-08-14T10:00:00.000Z',
        currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-08-14T10:00:00.000Z' },
      }],
    })
    const chosen = chosenSchemaRead(url, { ...chosenRevision(), stabilisedAt: '2026-08-14T12:00:00.000Z' })
    if (chosen) return chosen
    throw new Error(`Unexpected request: ${url}`)
  }))
  const sources = documents.map((doc, index) => ({ ...doc, sourceRepresentationRevisionId: batch.members[index]!.sourceRepresentationRevisionId }))
  render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={sources}
    openBatchExtractionId={null} pilotSchemaRevisionId={null}
    summary={pilotSummary({ phase: 'batch', schemaStabilised: true, pendingExtractionSourceDocumentCount: 1 })}
    guidedRequest="batch" onGuidedRequestHandled={() => {}} onNavigate={() => {}} />)
  expect(await screen.findByText(/This template is approved for batch extraction/)).toBeVisible()
  expect(screen.getByText('1 selected')).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: explicit ? /Failed.pdf/ : /Cancelled.pdf/ })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: explicit ? /Cancelled.pdf/ : /Failed.pdf/ })).not.toBeChecked()
})

it('selects only the reprocessed PDF and distinguishes the original batch from a fresh run of both PDFs', async () => {
  const listed = { ...batch, trial: false, members: batch.members.map(member => ({
    ...publishedMember(member, { currentReview: reviewed }), inputsRevised: member.sourceDocumentId === cancelledDocumentId,
  })) }
  const sources = documents.map((document, index) => ({
    ...document, sourceRepresentationRevisionId: index ? batch.members[index]!.sourceRepresentationRevisionId : '51000000-0000-4000-8002-000000000022',
  }))
  const starts: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [listed] })
    if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
    if (url.startsWith('/api/extraction-schemas?')) return response({
      extractionSchemas: [{
        extractionSchemaId: batch.extractionSchemaId, name: 'Places', createdAt: batch.createdAt,
        currentRevision: { schemaRevisionId, revisionNumber: 1, origin: 'researcher-edit', createdAt: batch.createdAt },
      }],
    })
    if (url === '/api/batch-extractions' && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)))
      return response({ batchExtraction: listed, disposition: 'created' })
    }
    const chosen = chosenSchemaRead(url, { ...chosenRevision(), stabilisedAt: '2026-08-14T12:00:00.000Z' })
    if (chosen) return chosen
    throw new Error(`Unexpected request: ${url}`)
  }))
  const common = { projectContextId, sourceDocuments: sources, pilotSchemaRevisionId: null, onNavigate: () => {} }
  const view = render(<BatchExtractionsPanel {...common} openBatchExtractionId={null} guidedRequest="batch"
    summary={pilotSummary({ phase: 'batch', schemaStabilised: true, pendingExtractionSourceDocumentCount: 1 })} />)
  expect(await screen.findByText(/This template is approved for batch extraction/)).toBeVisible()
  expect(screen.getByRole('checkbox', { name: /Failed.pdf/ })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: /Cancelled.pdf/ })).not.toBeChecked()
  expect(screen.getAllByText('Reviewed under this Revision')).toHaveLength(1)
  view.unmount()
  render(<BatchExtractionsPanel {...common} openBatchExtractionId={batchExtractionId} />)
  const notice = await screen.findByText(/This batch uses earlier PDF readings/)
  expect(notice).toHaveTextContent('earlier PDF readings for Failed.pdf.')
  expect(screen.getByText(/Inputs changed for Cancelled.pdf after this batch started/)).toBeVisible()
  expect(notice).toHaveTextContent('Run again processes all 2 documents')
  expect(starts).toHaveLength(0)
  fireEvent.click(await enabledRun('Run again'))
  await waitFor(() => expect(starts).toHaveLength(1))
  expect(starts[0]).toMatchObject({ force: true, sourceDocumentIds: [failedDocumentId, cancelledDocumentId] })
})

it('the project status\'s review opens the batch\'s review grid (ADR 0041)', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/batch-extractions?')) return response({
      batchExtractions: [{ ...batch, members: batch.members.map((member) => publishedMember(member)) }],
    })
    if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
    throw new Error(`Unexpected request: ${url}`)
  }))
  const onNavigate = vi.fn()
  const onGuidedRequestHandled = vi.fn()
  render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
    openBatchExtractionId={null} pilotSchemaRevisionId={null}
    summary={pilotSummary({ phase: 'review', schemaStabilised: true, reviewedSourceDocumentCount: 0 })}
    guidedRequest="review" onGuidedRequestHandled={onGuidedRequestHandled} onNavigate={onNavigate} />)

  await vi.waitFor(() => expect(onNavigate).toHaveBeenCalledWith({
    kind: 'project', projectContextId, tab: 'extractions', batchExtractionId, view: 'grid',
  }))
  expect(onGuidedRequestHandled).toHaveBeenCalledOnce()
})

it.each([false, true])('uses the live producer of each overlapping batch member (replacement reviewed: %s)', async (resultReviewed) => {
  const prior = publishedMember(batch.members[0]!)
  const moved = { ...prior, extractionId: batch.members[1]!.extractionId, inputsRevised: true,
    resultSchemaRevisionId: appendedRevisionId, resultReviewed }
  const newer = { ...batch, batchExtractionId: '51000000-0000-4000-8007-000000000002',
    createdAt: '2026-08-15T10:42:00.000Z', members: [moved] }
  vi.stubGlobal('fetch', vi.fn(async () => response({
    batchExtractions: [newer, { ...batch, members: [prior] }],
    // The older batch still has a live result on A, so the pair has no earlierResult.
    coveredSourceRevisions: [schemaRevisionId, appendedRevisionId].map(revision => ({
      sourceDocumentId: prior.sourceDocumentId, sourceRepresentationRevisionId: prior.sourceRepresentationRevisionId,
      schemaRevisionId: revision,
    })),
  })))
  const onNavigate = vi.fn()
  const common = { projectContextId, sourceDocuments: documents, openBatchExtractionId: null, pilotSchemaRevisionId: null,
    onNavigate, guidedRequest: 'review' as const }
  const summary = pilotSummary({ phase: 'review', schemaStabilised: true })
  const view = render(<BatchExtractionsPanel {...common} summary={summary} />)
  await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({
    kind: 'project', projectContextId, tab: 'extractions', batchExtractionId, view: 'grid',
  }))
  view.unmount()
  render(<BatchExtractionsPanel {...common} summary={{ ...summary, currentSchemaRevisionId: appendedRevisionId }} />)
  await waitFor(() => expect(onNavigate).toHaveBeenLastCalledWith({
    kind: 'project', projectContextId, tab: 'extractions',
    ...(!resultReviewed && { batchExtractionId: newer.batchExtractionId, view: 'grid' }),
  }))
})

it('limits guided bulk review to the selected revision and keeps both members in the manually opened grid', async () => {
  const members = batch.members.map((member, index) => ({
    ...publishedMember(member), inputsRevised: true, resultSchemaRevisionId: index ? appendedRevisionId : schemaRevisionId,
  }))
  const reads: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [{ ...batch, members }] })
    if (url.endsWith('/durable')) reads.push(url)
    return chosenSchemaRead(url) ?? Response.json({ error: { code: 'not_found' } }, { status: 404 })
  }))
  const onNavigate = vi.fn()
  const common = { projectContextId, sourceDocuments: documents, pilotSchemaRevisionId: null, onNavigate,
    summary: pilotSummary({ phase: 'review', schemaStabilised: true }) }
  const view = render(<BatchExtractionsPanel {...common} openBatchExtractionId={null} guidedRequest="review" />)
  await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({
    kind: 'project', projectContextId, tab: 'extractions', batchExtractionId, view: 'grid',
  }))
  const grid = <BatchExtractionsPanel {...common} openBatchExtractionId={batchExtractionId} openBatchExtractionView="grid" />
  view.rerender(grid)
  expect(await screen.findByText(/Showing only results for the selected template revision/)).toBeVisible()
  expect(reads).toEqual([`/api/extractions/${extractionId}/durable`])
  view.rerender(<BatchExtractionsPanel {...common} openBatchExtractionId={batchExtractionId} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Review in grid' }))
  view.rerender(<BatchExtractionsPanel {...common} openBatchExtractionId={batchExtractionId} openBatchExtractionView="grid" />)
  await waitFor(() => expect(reads).toContain(`/api/extractions/${members[1]!.extractionId}/durable`))
  expect(screen.queryByText(/Showing only results for the selected template revision/)).not.toBeInTheDocument()
})

it('points to the earlier completion in History instead of reviewing a different template in the grid', async () => {
  const member = { ...publishedMember(batch.members[0]!), inputsRevised: true }
  vi.stubGlobal('fetch', vi.fn(async () => response({
    batchExtractions: [{ ...batch, members: [member] }],
    coveredSourceRevisions: [{
      sourceDocumentId: member.sourceDocumentId, schemaRevisionId,
      sourceRepresentationRevisionId: member.sourceRepresentationRevisionId,
      earlierResult: { extractionId, snapshotVersion: 7, reviewed: false },
    }],
  })))
  const onNavigate = vi.fn()
  render(<BatchExtractionsPanel projectContextId={projectContextId} sourceDocuments={documents}
    openBatchExtractionId={null} pilotSchemaRevisionId={null} summary={pilotSummary({ phase: 'review', schemaStabilised: true })}
    guidedRequest="review" onNavigate={onNavigate} />)
  await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({ kind: 'project', projectContextId, tab: 'extractions' }))
  fireEvent.click(await screen.findByRole('button', { name: /Open Failed.pdf · Results 7/ }))
  expect(onNavigate).toHaveBeenLastCalledWith({
    kind: 'document', projectContextId, sourceDocumentId: member.sourceDocumentId, extractionId,
  })
})

describe('Batch Extraction pre-start & live ETA UI', () => {
  it('debounces pre-start estimates, aborts stale requests, formats copy without role="status", and handles replay/failure', async () => {
    vi.useFakeTimers()
    const baseNow = Date.parse('2026-08-14T12:00:00.000Z')
    vi.setSystemTime(baseNow)
    const estimateCalls: Array<{
      body: { sourceDocumentIds: string[]; strategy?: string }
      signal?: AbortSignal
    }> = []
    let nextEstimate: Record<string, unknown> = {
      available: true,
      estimatedMs: 12 * 60_000,
      estimatedQueueWaitMs: 0,
      calibrationSource: 'project',
      sampleCount: 4,
      documentCount: 2,
      totalPages: 3,
    }
    let failEstimate = false
    let holdFirst = false
    const held = Promise.withResolvers<Response>()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions/estimate')) {
          const body = JSON.parse(String(init?.body)) as { sourceDocumentIds: string[]; strategy?: string }
          estimateCalls.push({ body, signal: init?.signal ?? undefined })
          if (holdFirst && estimateCalls.length === 1) return held.promise
          if (failEstimate) return Response.json({ error: { code: 'unavailable', message: 'down' } }, { status: 503 })
          return Response.json(nextEstimate)
        }
        if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
        if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?')) {
          return response({
            extractionSchemas: [
              {
                extractionSchemaId: batch.extractionSchemaId,
                name: 'Places',
                createdAt: '2026-08-14T10:00:00.000Z',
                currentRevision: {
                  schemaRevisionId,
                  revisionNumber: 1,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:00:00.000Z',
                },
              },
            ],
          })
        }
        const chosen = chosenSchemaRead(url, { ...chosenRevision(), stabilisedAt: '2026-08-14T10:00:00.000Z' })
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )

    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    // Em-dash cleanup on approved banner.
    expect(screen.getByText('This template is approved for batch extraction. The full collection is unlocked.')).toBeVisible()
    // No placeholder while debouncing.
    expect(screen.queryByText(/Estimating/)).not.toBeInTheDocument()

    // Hold first estimate request, then change selection so the stale request aborts.
    holdFirst = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(estimateCalls).toHaveLength(1)
    expect(estimateCalls[0]!.signal?.aborted).toBe(false)

    fireEvent.click(screen.getByRole('checkbox', { name: /^Cancelled\.pdf/ }))
    expect(estimateCalls[0]!.signal?.aborted).toBe(true)
    held.resolve(
      Response.json({
        available: true,
        estimatedMs: 99 * 60_000,
        estimatedQueueWaitMs: 0,
        calibrationSource: 'project',
        sampleCount: 1,
        documentCount: 2,
        totalPages: 3,
      }),
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(estimateCalls).toHaveLength(2)
    expect(estimateCalls[1]!.body.sourceDocumentIds).toEqual([failedDocumentId])
    const estimateEl = screen.getByText('Takes about 12 min')
    expect(estimateEl.tagName).toBe('P')
    expect(estimateEl).not.toHaveAttribute('role')
    expect(estimateEl.closest('[role="status"]')).toBeNull()
    expect(estimateEl).toHaveClass('text-compact', 'text-ink-muted')

    // Fallback + queue occupied format.
    nextEstimate = {
      available: true,
      estimatedMs: 17 * 60_000,
      estimatedQueueWaitMs: 65_000,
      calibrationSource: 'fallback',
      sampleCount: 0,
      documentCount: 2,
      totalPages: 3,
    }
    fireEvent.click(screen.getByRole('checkbox', { name: /^Cancelled\.pdf/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(screen.getByText('Done in about 17 min, after work already queued · rough estimate')).toBeVisible()

    // Replay returns null estimate and never blocks Run.
    nextEstimate = {
      available: true,
      estimatedMs: 0,
      estimatedQueueWaitMs: 0,
      isReplay: true,
      calibrationSource: 'replay',
      sampleCount: 0,
      documentCount: 1,
      totalPages: 2,
    }
    fireEvent.click(screen.getByRole('checkbox', { name: /^Cancelled\.pdf/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(screen.queryByText(/Takes|Done in/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run 1 Source Document' })).toBeEnabled()

    // Failed estimate never renders text and never blocks Run.
    failEstimate = true
    fireEvent.click(screen.getByRole('checkbox', { name: /^Cancelled\.pdf/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(screen.queryByText(/Takes|Done in|Estimating/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeEnabled()
  })

  it('fixes the pilot banner em-dash and renders live 15s countdown in BatchExtractionsPanel', async () => {
    vi.useFakeTimers()
    const baseNow = Date.parse('2026-08-14T12:00:00.000Z')
    vi.setSystemTime(baseNow)
    const runningWithEstimate = {
      ...batch,
      executionStatus: 'RUNNING' as const,
      members: [
        publishedMember(batch.members[0]!),
        { ...batch.members[1]!, executionStatus: 'RUNNING' as const },
      ],
      estimate: {
        remainingMs: 2 * 60_000,
        estimatedTotalMs: 3 * 60_000,
        queueAheadCount: 0,
        basis: 'calibration' as const,
        computedAt: new Date(baseNow).toISOString(),
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [runningWithEstimate] })
        if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
        if (url.startsWith('/api/extraction-schemas?')) return response({ extractionSchemas: [] })
        const chosen = chosenSchemaRead(url)
        if (chosen) return chosen
        throw new Error(`Unexpected request: ${url}`)
      }),
    )

    render(
      <BatchExtractionsPanel
        projectContextId={projectContextId}
        sourceDocuments={documents}
        openBatchExtractionId={null}
        pilotSchemaRevisionId={null}
        summary={pilotSummary({ phase: 'pilot', currentSchemaRevisionReviewed: false })}
        onNavigate={() => {}}
      />,
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const statusLabel = screen.getByText('1 completed · 1 running')
    expect(statusLabel.nextElementSibling).toHaveAttribute('aria-live', 'off')
    expect(statusLabel.nextElementSibling).toHaveTextContent('· about 2 min left')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(75_000)
    })
    expect(screen.getByText('1 completed · 1 running').nextElementSibling).toHaveTextContent('· less than a minute left')
  })

  describe('Milestone 2 schema revision synchronization & 422 recovery', () => {
    const manyDocuments = Array.from(
      { length: PILOT_BATCH_SELECTION_LIMIT + 1 },
      (_, index) => ({
        sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
        name: `Source ${String(index + 1).padStart(2, '0')}.pdf`,
        pageCount: 1,
      }),
    )

    it('reloads PreparedTemplate in-place on external revision without unmounting, surfaces conflict without duplicate alert, and handles reload failure cleanly', async () => {
      let current = chosenRevision()
      let failHeadRead = false
      const rev2 = {
        ...chosenRevision(),
        origin: 'researcher-edit' as const,
        schemaRevisionId: appendedRevisionId,
        revisionNumber: 2,
        recordDescription: 'Updated remotely.',
        schemaNodes: [{ id: 'place', name: 'place', type: 'string' as const }],
      }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
          if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
          if (url.startsWith('/api/extraction-schemas?')) {
            if (failHeadRead) return Response.json({ error: { code: 'unavailable', message: 'Offline.' } }, { status: 503 })
            return response({
              extractionSchemas: [
                {
                  extractionSchemaId: batch.extractionSchemaId,
                  name: 'Places',
                  createdAt: current.createdAt,
                  currentRevision: {
                    schemaRevisionId: current.schemaRevisionId,
                    revisionNumber: current.revisionNumber,
                    origin: current.origin,
                    createdAt: current.createdAt,
                  },
                },
              ],
            })
          }
          if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: chosenRevision() })
          if (url.startsWith(`/api/schema-revisions/${appendedRevisionId}?`)) return response({ revision: rev2 })
          if (url.startsWith('/api/schema-revisions?')) {
            return response({
              revisions: [
                {
                  schemaRevisionId: current.schemaRevisionId,
                  extractionSchemaId: current.extractionSchemaId,
                  revisionNumber: current.revisionNumber,
                  origin: current.origin,
                  createdAt: current.createdAt,
                  stabilisedAt: current.stabilisedAt,
                  recordScope: current.recordScope,
                  summary: current.recordDescription,
                },
              ],
            })
          }
          throw new Error(`Unexpected request: ${url}`)
        }),
      )

      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      const fields = await screen.findByLabelText('Extraction Template fields')
      await within(fields).findByText('One place record.')

      // Start an unsaved local edit inside PreparedTemplate (e.g. open field editor input).
      fireEvent.click(within(fields).getByRole('button', { name: 'Edit place' }))
      const nameInput = within(fields).getByPlaceholderText('field_name')
      fireEvent.change(nameInput, { target: { value: 'local_unsaved_place' } })
      fireEvent.click(within(fields).getByRole('button', { name: 'Save' }))

      // External revision arrives: PreparedTemplate stays mounted in-place and surfaces conflict without duplicate role="alert".
      current = rev2
      act(() => {
        notifySchemaMutation({
          projectContextId,
          kind: 'revision',
          extractionSchemaId: batch.extractionSchemaId,
          schemaRevisionId: appendedRevisionId,
          revision: rev2,
        })
      })

      const reloadBtn = await screen.findByRole('button', { name: 'Reload latest template' })
      expect(reloadBtn).toBeVisible()
      // PreparedTemplate was not unmounted (never cleared back to "Loading templates…").
      expect(screen.getByLabelText('Extraction Template fields')).toBe(fields)
      // Only SchemaPanel renders role="alert" for the conflict; RunBar's helper is non-alert.
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeDisabled()

      // If reloadFromServer() rejects, show error cleanly and keep button usable.
      failHeadRead = true
      fireEvent.click(reloadBtn)
      expect(await screen.findByText(/Template Revision request failed|Offline\./)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Reload latest template' })).toBeEnabled()

      // Once server responds, Reload latest template adopts rev 2 cleanly.
      failHeadRead = false
      fireEvent.click(screen.getByRole('button', { name: 'Reload latest template' }))
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Reload latest template' })).not.toBeInTheDocument())
      expect(await within(fields).findByText('Updated remotely.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Run 2 Source Documents' })).toBeEnabled()
    })

    it('updates the Extraction Template dropdown immediately when SchemaPanel Reload Current Template Revision resolves a 409 conflict without focus sync', async () => {
      let current = chosenRevision()
      const rev2 = {
        ...chosenRevision(),
        origin: 'researcher-edit' as const,
        schemaRevisionId: appendedRevisionId,
        revisionNumber: 2,
        recordDescription: 'Updated in other tab.',
        schemaNodes: [{ id: 'place', name: 'place', type: 'string' as const }],
      }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/schema-revisions' && init?.method === 'POST') {
            current = rev2
            return Response.json(
              {
                error: {
                  code: 'revision_conflict',
                  message: 'The Current Template Revision has changed.',
                  details: { currentRevision: rev2 },
                },
              },
              { status: 409 },
            )
          }
          if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
          if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
          if (url.startsWith('/api/extraction-schemas?')) {
            return response({
              extractionSchemas: [
                {
                  extractionSchemaId: batch.extractionSchemaId,
                  name: 'Places',
                  createdAt: current.createdAt,
                  currentRevision: {
                    schemaRevisionId: current.schemaRevisionId,
                    revisionNumber: current.revisionNumber,
                    origin: current.origin,
                    createdAt: current.createdAt,
                  },
                },
              ],
            })
          }
          if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: chosenRevision() })
          if (url.startsWith(`/api/schema-revisions/${appendedRevisionId}?`)) return response({ revision: rev2 })
          if (url.startsWith('/api/schema-revisions?')) {
            return response({
              revisions: [
                {
                  schemaRevisionId: current.schemaRevisionId,
                  extractionSchemaId: current.extractionSchemaId,
                  revisionNumber: current.revisionNumber,
                  origin: current.origin,
                  createdAt: current.createdAt,
                  stabilisedAt: current.stabilisedAt,
                  recordScope: current.recordScope,
                  summary: current.recordDescription,
                },
              ],
            })
          }
          throw new Error(`Unexpected request: ${url}`)
        }),
      )

      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      const fields = await screen.findByLabelText('Extraction Template fields')
      await within(fields).findByText('One place record.')

      const templateSelect = screen.getByLabelText('Extraction Template') as HTMLSelectElement
      expect(templateSelect.selectedOptions[0]?.textContent).toBe('Places · Template Revision 1')

      // Trigger an immediate save (record scope change) that hits 409 revision_conflict.
      fireEvent.change(screen.getByLabelText('Batch extraction strategy'), {
        target: { value: 'CATALOG' },
      })

      const bannerReloadBtn = await within(fields).findByRole('button', {
        name: 'Reload Current Template Revision',
      })
      fireEvent.click(bannerReloadBtn)

      await waitFor(() => {
        expect(
          within(fields).queryByRole('button', { name: 'Reload Current Template Revision' }),
        ).not.toBeInTheDocument()
      })
      expect(await within(fields).findByText('Updated in other tab.')).toBeVisible()
      await waitFor(() => {
        expect(templateSelect.selectedOptions[0]?.textContent).toBe('Places · Template Revision 2')
      })
    })

    it('unlocks collection-scale Run immediately when the same revision is stabilised via schema sync', async () => {
      let current = chosenRevision()
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/stabilise_schema_revision' && init?.method === 'POST') {
            current = { ...current, stabilisedAt: '2026-08-14T12:00:00.000Z' }
            return response({ schemaRevisionId, stabilisedAt: current.stabilisedAt })
          }
          if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
          if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
          if (url.startsWith('/api/extraction-schemas?')) {
            return response({
              extractionSchemas: [
                {
                  extractionSchemaId: batch.extractionSchemaId,
                  name: 'Places',
                  createdAt: current.createdAt,
                  currentRevision: {
                    schemaRevisionId: current.schemaRevisionId,
                    revisionNumber: current.revisionNumber,
                    origin: current.origin,
                    createdAt: current.createdAt,
                  },
                },
              ],
            })
          }
          if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: current })
          if (url.startsWith('/api/schema-revisions?')) {
            return response({
              revisions: [
                {
                  schemaRevisionId: current.schemaRevisionId,
                  extractionSchemaId: current.extractionSchemaId,
                  revisionNumber: current.revisionNumber,
                  origin: current.origin,
                  createdAt: current.createdAt,
                  stabilisedAt: current.stabilisedAt,
                  recordScope: current.recordScope,
                  summary: current.recordDescription,
                },
              ],
            })
          }
          throw new Error(`Unexpected request: ${url}`)
        }),
      )

      renderPanel(vi.fn(), null, manyDocuments)
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      expect(await screen.findByText(/isn't approved for batch extraction yet/)).toBeVisible()
      expect(screen.getByRole('button', { name: `Run ${manyDocuments.length} Source Documents` })).toBeDisabled()

      await act(async () => {
        await stabiliseSchemaRevision({ projectContextId, schemaRevisionId })
      })

      expect(await screen.findByText(/This template is approved for batch extraction/)).toBeVisible()
      expect(screen.getByRole('button', { name: `Run ${manyDocuments.length} Source Documents` })).toBeEnabled()
    })

    it('reconciles 422 invalid_batch_selection in PreparedTemplate: updates stale template or preserves server message on batch_conflict', async () => {
      let current = chosenRevision()
      const rev2 = {
        ...chosenRevision(),
        schemaRevisionId: appendedRevisionId,
        revisionNumber: 2,
        recordDescription: 'Latest server revision.',
      }
      const posted: Array<Record<string, unknown>> = []
      let mode: 'stale_pins' | 'deleted_doc' | 'ok' = 'stale_pins'

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [] })
          if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
          if (url.startsWith('/api/extraction-schemas?')) {
            return response({
              extractionSchemas: [
                {
                  extractionSchemaId: batch.extractionSchemaId,
                  name: 'Places',
                  createdAt: current.createdAt,
                  currentRevision: {
                    schemaRevisionId: current.schemaRevisionId,
                    revisionNumber: current.revisionNumber,
                    origin: current.origin,
                    createdAt: current.createdAt,
                  },
                },
              ],
            })
          }
          if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: chosenRevision() })
          if (url.startsWith(`/api/schema-revisions/${appendedRevisionId}?`)) return response({ revision: rev2 })
          if (url.startsWith('/api/schema-revisions?')) {
            return response({
              revisions: [
                {
                  schemaRevisionId: current.schemaRevisionId,
                  extractionSchemaId: current.extractionSchemaId,
                  revisionNumber: current.revisionNumber,
                  origin: current.origin,
                  createdAt: current.createdAt,
                  stabilisedAt: current.stabilisedAt,
                  recordScope: current.recordScope,
                  summary: current.recordDescription,
                },
              ],
            })
          }
          if (url === '/api/batch-extractions' && init?.method === 'POST') {
            posted.push(JSON.parse(String(init.body)))
            if (mode === 'stale_pins') {
              current = rev2
              mode = 'deleted_doc'
              return Response.json(
                {
                  error: {
                    code: 'invalid_batch_selection',
                    message: 'Use the Current Schema Revision and Source Documents in this Project Context with a Source Representation.',
                  },
                },
                { status: 422 },
              )
            }
            if (mode === 'deleted_doc') {
              mode = 'ok'
              return Response.json(
                {
                  error: {
                    code: 'invalid_batch_selection',
                    message: 'A selected Source Document is no longer in this Project Context.',
                  },
                },
                { status: 422 },
              )
            }
            return response({ batchExtraction: { ...batch, schemaRevisionId: appendedRevisionId }, disposition: 'created' })
          }
          throw new Error(`Unexpected request: ${url}`)
        }),
      )

      renderPanel()
      fireEvent.click(screen.getByRole('button', { name: 'Custom Batch Extraction' }))
      await screen.findByText('One place record.')
      fireEvent.click(await enabledRun('Run 2 Source Documents'))

      // Stale schema pin -> schema.sync() adopts rev 2 and explains the template updated.
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The template updated to the latest revision. Review it and run again.',
      )
      expect(await screen.findByText('Latest server revision.')).toBeVisible()

      // Clicking Run again when schema IS current (noop) but a document was deleted preserves server's message.
      fireEvent.click(await enabledRun('Run 2 Source Documents'))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'A selected Source Document is no longer in this Project Context.',
      )

      // Retrying succeeds with rev 2.
      fireEvent.click(await enabledRun('Run 2 Source Documents'))
      await waitFor(() => expect(posted).toHaveLength(3))
      expect(posted[0]).toMatchObject({ schemaRevisionId })
      expect(posted[1]).toMatchObject({ schemaRevisionId: appendedRevisionId })
      expect(posted[2]).toMatchObject({ schemaRevisionId: appendedRevisionId })
    })

    it('updates pinnedSchemaCurrent on 422 invalid_batch_selection and clears it on 404 or empty revisions in BatchExtractionsPanel', async () => {
      let currentMode: 'rev1' | 'rev2' | 'deleted404' | 'empty' = 'rev1'
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url.startsWith('/api/batch-extractions?')) return response({ batchExtractions: [batch] })
          if (url.startsWith('/api/batch-schema-suggestions?')) return response({ batchSchemaSuggestions: [] })
          if (url.startsWith(`/api/schema-revisions/${schemaRevisionId}?`)) return response({ revision: chosenRevision() })
          if (url.startsWith('/api/schema-revisions?')) {
            if (currentMode === 'deleted404') {
              return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
            }
            if (currentMode === 'empty') {
              return response({ revisions: [] })
            }
            const revId = currentMode === 'rev2' ? appendedRevisionId : schemaRevisionId
            const revNum = currentMode === 'rev2' ? 2 : 1
            return response({
              revisions: [
                {
                  schemaRevisionId: revId,
                  extractionSchemaId: batch.extractionSchemaId,
                  revisionNumber: revNum,
                  origin: 'researcher-edit',
                  createdAt: '2026-08-14T10:01:00.000Z',
                  recordScope: 'document',
                  summary: 'place',
                },
              ],
            })
          }
          if (url === '/api/batch-extractions' && init?.method === 'POST') {
            currentMode = 'rev2'
            return Response.json(
              {
                error: {
                  code: 'invalid_batch_selection',
                  message: 'Use the Current Schema Revision.',
                },
              },
              { status: 422 },
            )
          }
          throw new Error(`Unexpected request: ${url}`)
        }),
      )

      renderPanel(vi.fn(), batchExtractionId)
      const rerun = await screen.findByRole('button', { name: 'Run again' })
      expect(rerun).toBeEnabled()

      // Clicking Run again returns 422 -> re-fetches pinnedSchemaCurrent -> shows runAgainRefusal & disables Run again inline.
      fireEvent.click(rerun)
      expect(
        await screen.findByText(/Template Revision 1 is no longer the current revision of Places/),
      ).toBeVisible()
      expect(screen.getByRole('button', { name: 'Run again' })).toBeDisabled()

      // When listSchemaRevisions 404s (deleted schema) on sync, pinnedSchemaCurrent clears to null.
      currentMode = 'deleted404'
      act(() => {
        notifySchemaMutation({
          projectContextId,
          kind: 'deleted',
          extractionSchemaId: batch.extractionSchemaId,
        })
      })
      await waitFor(() =>
        expect(
          screen.queryByText(/Template Revision 1 is no longer the current revision of Places/),
        ).not.toBeInTheDocument(),
      )

      // Set back to rev2, then empty [] also clears pinnedSchemaCurrent to null.
      currentMode = 'rev2'
      act(() => {
        notifySchemaMutation({
          projectContextId,
          kind: 'revision',
          extractionSchemaId: batch.extractionSchemaId,
          schemaRevisionId: appendedRevisionId,
        })
      })
      expect(
        await screen.findByText(/Template Revision 1 is no longer the current revision of Places/),
      ).toBeVisible()

      currentMode = 'empty'
      act(() => {
        notifySchemaMutation({
          projectContextId,
          kind: 'revision',
          extractionSchemaId: batch.extractionSchemaId,
          schemaRevisionId,
        })
      })
      await waitFor(() =>
        expect(
          screen.queryByText(/Template Revision 1 is no longer the current revision of Places/),
        ).not.toBeInTheDocument(),
      )
    })
  })
})
