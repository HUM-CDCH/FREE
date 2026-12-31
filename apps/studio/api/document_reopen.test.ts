import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { describe, expect, it, vi } from 'vitest'
import type { ExtractionAttemptSnapshot, ExtractionModule } from 'extraction'
import type { DocumentReopenSnapshot } from '../../../packages/db/src/project-store.js'
import { documentReopenResponseSchema } from '../shared/projectContext.contract.js'
import { createGetDocumentReopen } from './document_reopen.js'

const projectId = '11111111-1111-4111-8111-111111111111'
const documentId = '22222222-2222-4222-8222-222222222222'
const representationId = '33333333-3333-4333-8333-333333333333'
const schemaRevisionId = '55555555-5555-4555-8555-555555555555'
const extractionId = '99999999-9999-4999-8999-999999999999'
const extractionSchemaId = '77777777-7777-4777-8777-777777777777'
/** The revision that reprocessing publishes after `representationId`. */
const reprocessedRepresentationId = '44444444-4444-4444-8444-444444444444'
const definition = {
  recordDescription: 'One title record.',
  schemaNodes: [{ id: 'title', name: 'title', type: 'string' }],
}

const extraction: ExtractionAttemptSnapshot = {
  extractionId,
  sourceDocumentId: documentId,
  sourceRepresentationRevisionId: representationId,
  sourceRepresentationRevisionNumber: 2,
  preprocessId: 'kei-exp:run-1:g1',
  schemaRevisionId,
  extractionSchemaId,
  schemaRevisionNumber: 2,
  strategy: 'ARTICLE',
  requestedModels: null,
  requestedSettings: { article: REFERENCE_ARTICLE },
  executionStatus: 'COMPLETED',
  finalizedReview: { snapshotVersion: 1, feedbackVersion: 2, createdAt: new Date('2026-08-10T01:30:00Z') },
  batchExtractionId: null,
  createdAt: new Date('2026-08-10T01:00:00Z'),
}

function snapshot(schemaTree: unknown = definition): DocumentReopenSnapshot {
  return {
    projectContext: {
      projectContextId: projectId,
      name: 'Project',
      createdAt: new Date('2026-08-10T00:00:00Z'),
    },
    sourceDocument: {
      sourceDocumentId: documentId,
      name: 'source.pdf',
      createdAt: new Date('2026-08-10T00:00:00Z'),
    },
    sourceRepresentation: {
      sourceRepresentationId: representationId,
      revisionNumber: 2,
      createdAt: new Date('2026-08-10T01:00:00Z'),
    },

    extractionSchema: {
      extractionSchemaId,
      name: 'Titles',
      schemaRevisionId,
      revisionNumber: 2,
      schemaTree,
      recordScope: 'document',
      sourceCoverage: null,
    },
  }
}

function extractionModule(overrides: Partial<ExtractionModule> = {}) {
  return {
    runSingle: vi.fn(),
    cancelSingle: vi.fn(),
    prepareReview: vi.fn(),
    finalizeReview: vi.fn(),
    readDocumentExtractions: vi.fn(async () => ({
      sourceRepresentationRevisionId: representationId,
      latestAttempt: extraction,
      latestReviewed: extraction,
    })),
    scheduleBatch: vi.fn(),
    listBatches: vi.fn(),
    readBatch: vi.fn(),
    readBatchResults: vi.fn(),
    retryBatch: vi.fn(),
    ...overrides,
  } as ExtractionModule
}

const url = (query = '') =>
  new Request(
    `http://studio/api/project-contexts/${projectId}/source-documents/${documentId}/reopen${query}`,
  )

describe('document reopen ExtractionModule projection', () => {
  it('scopes the normal attempt to the selected template but keeps the single-run guard across templates', async () => {
    const store = { getDocumentReopenSnapshot: vi.fn(async () => snapshot()) }
    const reader = extractionModule({
      readDocumentExtractions: async input => ({
        sourceRepresentationRevisionId: representationId,
        latestAttempt: input.extractionSchemaId ? null : extraction,
        newestAttempt: extraction, latestReviewed: null,
      }),
    })
    const get = createGetDocumentReopen(store, reader)
    const response = await get(url('?extractionSchemaId=' + extractionSchemaId))
    expect(store.getDocumentReopenSnapshot).toHaveBeenCalledWith(projectId, documentId, undefined, extractionSchemaId)
    const parsed = documentReopenResponseSchema.parse(await response.json())
    expect(parsed.latestAttempt).toBeNull()
    expect(parsed.newestAttempt?.extractionId).toBe(extractionId)
    expect((await get(url('?extractionSchemaId=bad'))).status).toBe(422)
  })

  it.each(['', `?extractionId=${extractionId}`])('opens the current schema for editing while preserving extraction pins (%s)', async (query) => {
    const current = snapshot({ ...definition, recordDescription: 'Updated description.' })
    current.extractionSchema = {
      ...current.extractionSchema!,
      schemaRevisionId: '66666666-6666-4666-8666-666666666666',
      revisionNumber: 3,
    }
    const response = await createGetDocumentReopen({
      getDocumentReopenSnapshot: vi.fn(async (_project: string, _document: string, pins?: unknown) =>
        pins ? snapshot() : current),
    }, extractionModule())(url(query))
    const body = documentReopenResponseSchema.parse(await response.json())

    expect(body.extractionSchema).toMatchObject({
      schemaRevisionId: current.extractionSchema.schemaRevisionId,
      revisionNumber: 3,
      recordDescription: 'Updated description.',
    })
    for (const attempt of [body.latestAttempt, body.latestReviewed]) {
      expect(attempt).toMatchObject({
        schemaRevisionId,
        extractionSchema: { revisionNumber: 2, ...definition },
      })
    }
  })

  it('reopens the current schema and each attempt\'s pinned schema with their own record scopes', async () => {
    const current = snapshot()
    current.extractionSchema = { ...current.extractionSchema!, schemaRevisionId: '66666666-6666-4666-8666-666666666666',
      revisionNumber: 3, recordScope: 'records' }
    const pinned = snapshot()
    pinned.extractionSchema = { ...pinned.extractionSchema!, recordScope: null }
    const response = await createGetDocumentReopen({
      getDocumentReopenSnapshot: vi.fn(async (_project: string, _document: string, pins?: unknown) => pins ? pinned : current),
    }, extractionModule())(url())
    const body = documentReopenResponseSchema.parse(await response.json())
    expect(body.extractionSchema).toMatchObject({ revisionNumber: 3, recordScope: 'records', ...definition })
    for (const attempt of [body.latestAttempt, body.latestReviewed])
      expect(attempt?.extractionSchema).toEqual({ extractionSchemaId, revisionNumber: 2, ...definition, recordScope: null })
  })

  it('refuses a stored scope other than document or records as unreadable state', async () => {
    const current = snapshot()
    current.extractionSchema = { ...current.extractionSchema!, recordScope: 'catalog' as never }
    const response = await createGetDocumentReopen({ getDocumentReopenSnapshot: vi.fn(async () => current) },
      extractionModule())(url())
    expect(response.status).toBe(503)
  })

  it('opens the current schema with the source declaration its revision was saved with; an unreadable one is refused', async () => {
    const excerpted = { complete: false, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] }
    const reopen = async (sourceCoverage: unknown) => {
      const current = snapshot()
      current.extractionSchema = { ...current.extractionSchema!, sourceCoverage }
      const response = await createGetDocumentReopen({ getDocumentReopenSnapshot: vi.fn(async () => current) },
        extractionModule())(url())
      if (response.status !== 200) return { status: response.status }
      return documentReopenResponseSchema.parse(await response.json()).extractionSchema?.sourceCoverage
    }

    expect(await reopen(excerpted)).toEqual(excerpted)
    expect(await reopen({ complete: true })).toEqual({ complete: true })
    expect(await reopen(null)).toBeNull()
    expect(await reopen([{ nodeId: 'legacy', present: 1, total: 2 }])).toEqual({ status: 503 })
  })

  it('combines source/schema state with module-owned latest attempts', async () => {
    const getDocumentReopenSnapshot = vi.fn(async () => snapshot())
    const module = extractionModule()
    const response = await createGetDocumentReopen(
      { getDocumentReopenSnapshot },
      module,
    )(url())
    const body = documentReopenResponseSchema.parse(await response.json())

    expect(response.status).toBe(200)
    expect(module.readDocumentExtractions).toHaveBeenCalledWith({
      sourceDocumentId: documentId,
      extractionSchemaId,
    })
    expect(body.latestAttempt).toMatchObject({
      extractionId,
      sourceRepresentationRevisionId: representationId,
      schemaRevisionId,
      executionStatus: 'COMPLETED',
    })
    // The latest reviewed Extraction names the finalized cut a reopen opens it on.
    expect(body.latestReviewed?.finalizedReview).toEqual({ snapshotVersion: 1, feedbackVersion: 2, createdAt: '2026-08-10T01:30:00.000Z' })
    expect(
      body.latestAttempt?.sourceRepresentation.resources.sourcePdfUrl,
    ).toContain(
      `/api/project-contexts/${projectId}/source-representations/${representationId}/pdf?v=2026-08-10T01%3A00%3A00.000Z`,
    )
  })

  it.each([
    { reopen: 'a plain reopen without Extractions', query: '', attempt: null, head: representationId, current: true },
    { reopen: 'a plain reopen', query: '', attempt: extraction, head: representationId, current: true },
    {
      reopen: 'a reopen by an Extraction on the current revision',
      query: `?extractionId=${extractionId}`,
      attempt: extraction,
      head: representationId,
      current: true,
    },
    {
      reopen: 'a reopen by an Extraction on a superseded revision',
      query: `?extractionId=${extractionId}`,
      attempt: extraction,
      head: reprocessedRepresentationId,
      current: false,
    },
  ])('states whether $reopen opens the current Source Representation', async ({ query, attempt, head, current }) => {
    const pinned = snapshot()
    // The unpinned read is the Source Document's current snapshot.
    const currentSnapshot: DocumentReopenSnapshot = head === representationId
      ? pinned
      : {
          ...pinned,
          sourceRepresentation: {
            sourceRepresentationId: head,
            revisionNumber: 3,
            createdAt: new Date('2026-08-11T00:00:00Z'),
          },
        }
    const response = await createGetDocumentReopen(
      {
        getDocumentReopenSnapshot: vi.fn(async (_project: string, _document: string, pins?: unknown) =>
          pins ? pinned : currentSnapshot),
      },
      extractionModule({
        readDocumentExtractions: vi.fn(async () => ({
          sourceRepresentationRevisionId: representationId,
          latestAttempt: attempt,
          latestReviewed: attempt,
        })),
      }),
    )(url(query))
    const body = documentReopenResponseSchema.parse(await response.json())

    expect(response.status).toBe(200)
    expect(body.sourceRepresentation).toMatchObject({
      sourceRepresentationId: representationId,
      revisionNumber: 2,
      current,
    })
  })

  it('asks the module for a requested Extraction and pins the source snapshot read', async () => {
    const getDocumentReopenSnapshot = vi.fn(async () => snapshot())
    const module = extractionModule()
    const response = await createGetDocumentReopen(
      { getDocumentReopenSnapshot },
      module,
    )(url(`?extractionId=${extractionId}`))

    expect(response.status).toBe(200)
    expect(module.readDocumentExtractions).toHaveBeenCalledWith({
      sourceDocumentId: documentId,
      extractionId,
    })
    expect(getDocumentReopenSnapshot).toHaveBeenCalledWith(
      projectId,
      documentId,
      {
        sourceRepresentationRevisionId: representationId,
        schemaRevisionId,
      },
    )
  })

  it('opens the current revision of the routed template without inheriting another template’s review', async () => {
    const other = '88888888-8888-4888-8888-888888888888'
    const getDocumentReopenSnapshot = vi.fn(async (_project: string, _document: string, pins?: unknown, preferred?: string) => {
      const current = snapshot()
      if (pins) return current
      return { ...current, extractionSchema: {
        ...current.extractionSchema!, extractionSchemaId: preferred ?? other, revisionNumber: 3,
        schemaRevisionId: '99999999-9999-4999-8999-999999999999',
      } }
    })
    const module = extractionModule({
      readDocumentExtractions: vi.fn(async input => ({
        sourceRepresentationRevisionId: representationId,
        latestAttempt: extraction,
        latestReviewed: input.extractionId ? extraction : null,
      })),
    })
    const reopen = createGetDocumentReopen({ getDocumentReopenSnapshot }, module)
    const result = await reopen(url(`?extractionId=${extractionId}&extractionSchemaId=${other}`))
    const body = documentReopenResponseSchema.parse(await result.json())
    expect(body.extractionSchema).toMatchObject({ extractionSchemaId, revisionNumber: 3 })
    expect(body.latestAttempt?.extractionSchema.revisionNumber).toBe(2)
    expect(body.latestReviewed).toBeNull()
  })

  it('keeps the active template’s newest run separate from a later blocking extraction', async () => {
    const next = { ...extraction, extractionId: '88888888-8888-4888-8888-888888888888' }
    const other = { ...extraction, extractionId: '99999999-9999-4999-8999-999999999999',
      extractionSchemaId: '99999999-9999-4999-8999-999999999998',
      schemaRevisionId: '99999999-9999-4999-8999-999999999997', executionStatus: 'PAUSED' as const }
    const module = extractionModule({
      readDocumentExtractions: async input => ({
        sourceRepresentationRevisionId: representationId,
        latestAttempt: input.extractionId ? extraction : next,
        newestAttempt: other, latestReviewed: null,
      }),
    })
    const getDocumentReopenSnapshot = vi.fn(async (_project: string, _doc: string, pins?: { schemaRevisionId: string }) => {
      const current = snapshot()
      if (pins?.schemaRevisionId === other.schemaRevisionId)
        current.extractionSchema = { ...current.extractionSchema!, extractionSchemaId: other.extractionSchemaId, schemaRevisionId: other.schemaRevisionId }
      return current
    })
    const reopen = createGetDocumentReopen({ getDocumentReopenSnapshot }, module)
    const result = await reopen(url(`?extractionId=${extractionId}`))
    const body = documentReopenResponseSchema.parse(await result.json())
    expect(body.latestAttempt?.extractionId).toBe(extractionId)
    expect(body.newestTemplateExtractionId).toBe(next.extractionId)
    expect(body.newestAttempt?.extractionId).toBe(other.extractionId)
  })

  it('uses the producer of a linked historical snapshot and rejects unbound snapshot numbers', async () => {
    const readDocumentExtractions = vi.fn(async () => ({
      sourceRepresentationRevisionId: representationId,
      latestAttempt: extraction, newestAttempt: extraction, latestReviewed: null,
    }))
    const reopen = createGetDocumentReopen({ getDocumentReopenSnapshot: async () => snapshot() }, extractionModule({ readDocumentExtractions }))
    for (const q of ['?snapshotVersion=1', `?extractionId=${extractionId}&snapshotVersion=-1`])
      expect((await reopen(url(q))).status).toBe(422)
    expect(readDocumentExtractions).not.toHaveBeenCalled()
    expect((await reopen(url(`?extractionId=${extractionId}&snapshotVersion=2`))).status).toBe(200)
    expect(readDocumentExtractions).toHaveBeenNthCalledWith(1, expect.objectContaining({ extractionId, snapshotVersion: 2 }))
    expect(readDocumentExtractions).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ snapshotVersion: 2 }))
  })

  it('names the Extraction the document opens on beside a routed older one', async () => {
    const newest = { ...extraction, extractionId: '88888888-8888-4888-8888-888888888888' }
    const module = extractionModule({
      readDocumentExtractions: vi.fn(async (input: { extractionId?: string }) => ({
        sourceRepresentationRevisionId: representationId,
        latestAttempt: input.extractionId ? extraction : newest,
        latestReviewed: null,
      })),
    })
    const reopen = createGetDocumentReopen({ getDocumentReopenSnapshot: vi.fn(async () => snapshot()) }, module)
    const routed = documentReopenResponseSchema.parse(await (await reopen(url(`?extractionId=${extractionId}`))).json())
    expect(routed.latestAttempt?.extractionId).toBe(extractionId)
    expect(routed.newestAttempt?.extractionId).toBe(newest.extractionId)
    expect(module.readDocumentExtractions).toHaveBeenCalledWith({ sourceDocumentId: documentId, extractionSchemaId })
    vi.mocked(module.readDocumentExtractions).mockClear()
    const plain = documentReopenResponseSchema.parse(await (await reopen(url())).json())
    expect(plain.newestAttempt).toEqual(plain.latestAttempt)
    expect(module.readDocumentExtractions).toHaveBeenCalledOnce()
  })

  it('fails closed before extraction reads when the project/source is inaccessible', async () => {
    const module = extractionModule()
    const response = await createGetDocumentReopen(
      { getDocumentReopenSnapshot: vi.fn(async () => null) },
      module,
    )(url(`?extractionId=${extractionId}`))

    expect(response.status).toBe(404)
    expect(module.readDocumentExtractions).not.toHaveBeenCalled()
  })

  it('rejects mixed-owner extraction pins with the existing not-found shape', async () => {
    const getDocumentReopenSnapshot = vi.fn(
      async (
        _projectContextId: string,
        _sourceDocumentId: string,
        pins?: unknown,
      ) => (pins ? null : snapshot()),
    )
    const response = await createGetDocumentReopen(
      { getDocumentReopenSnapshot },
      extractionModule(),
    )(url(`?extractionId=${extractionId}`))

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'not_found' },
    })
  })

  it('fails closed for unreadable schema state and missing module authority', async () => {
    const invalidSchema = await createGetDocumentReopen(
      {
        getDocumentReopenSnapshot: vi.fn(async () =>
          snapshot({ schemaNodes: 'not-an-array' }),
        ),
      },
      extractionModule(),
    )(url())
    expect(invalidSchema.status).toBe(503)
    await expect(invalidSchema.json()).resolves.toMatchObject({
      error: { code: 'persistence_unavailable' },
    })

    const missing = await createGetDocumentReopen(
      { getDocumentReopenSnapshot: vi.fn(async () => snapshot()) },
      extractionModule({
        readDocumentExtractions: vi.fn(async () => null),
      }),
    )(url(`?extractionId=${extractionId}`))
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toMatchObject({
      error: { code: 'not_found' },
    })
  })
})
