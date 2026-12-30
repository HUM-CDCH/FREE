// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendSchemaRevision,
  awaitPendingSchemaWrites,
  beginPendingSchemaDisposal,
  createExtractionSchema,
  deleteExtractionSchema,
  fetchCurrentSchemaHead,
  getSchemaRevision,
  initializeSchemaRevision,
  listExtractionSchemas,
  listSchemaRevisions,
  notifySchemaMutation,
  renameExtractionSchema,
  SchemaRevisionConflictError,
  subscribeProjectSchemaSync,
  trackSchemaWrite,
} from './schemaRevisions'
import {
  applyBatchSchemaSuggestion,
  createSpreadsheetBatchSchemaSuggestion,
} from './projectContexts/batchExtractions'
import { stabiliseSchemaRevision } from './projectContexts/schemaGovernance'

const PROJECT = '51000000-0000-4000-8000-000000000001'
const SCHEMA = '51000000-0000-4000-8003-000000000001'
const REVISION = '51000000-0000-4000-8004-000000000001'
const revision = {
  schemaRevisionId: REVISION,
  extractionSchemaId: SCHEMA,
  revisionNumber: 1,
  origin: 'researcher-edit' as const,
  createdAt: '2026-08-01T12:00:00.000Z',
  stabilisedAt: null,
  recordDescription: 'One site record.',
  recordScope: 'records' as const,
  schemaNodes: [{ id: 'node-site', name: 'site', type: 'string' as const }],
}

const definition = {
  recordDescription: revision.recordDescription,
  schemaNodes: revision.schemaNodes,
}

afterEach(() => vi.unstubAllGlobals())

describe('template revision client', () => {
  it('keeps older templates reachable after the first page without widening a bounded read', async () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      extractionSchemaId: SCHEMA.slice(0, -3) + String(index + 1).padStart(3, '0'),
      name: `Template ${index + 1}`, createdAt: revision.createdAt, currentRevision: null,
    }))
    const fetch = vi.fn(async (url: string) => {
      const offset = Number(new URL(url, 'http://test').searchParams.get('offset'))
      return Response.json({ extractionSchemas: rows.slice(offset, offset + 20) })
    })
    vi.stubGlobal('fetch', fetch)
    expect(await listExtractionSchemas(PROJECT)).toEqual(rows)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await listExtractionSchemas(PROJECT, 20)).toHaveLength(20)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('lists project templates through the bounded same-origin DTO', async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        extractionSchemas: [
          {
            extractionSchemaId: SCHEMA,
            name: 'Places',
            createdAt: revision.createdAt,
            currentRevision: {
              schemaRevisionId: REVISION,
              revisionNumber: 1,
              origin: 'researcher-edit',
              createdAt: revision.createdAt,
            },
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetch)

    await expect(listExtractionSchemas(PROJECT, 10)).resolves.toHaveLength(1)
    expect(fetch).toHaveBeenCalledWith(
      `/api/extraction-schemas?projectContextId=${PROJECT}&limit=10`,
      { signal: undefined, credentials: 'same-origin' },
    )
  })

  it('renames a template through its project-owned endpoint', async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        extractionSchema: {
          extractionSchemaId: SCHEMA,
          name: 'Historic places',
          createdAt: revision.createdAt,
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)

    await expect(
      renameExtractionSchema(PROJECT, SCHEMA, 'Historic places'),
    ).resolves.toMatchObject({ name: 'Historic places' })
    expect(fetch).toHaveBeenCalledWith(`/api/extraction-schemas/${SCHEMA}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ projectContextId: PROJECT, name: 'Historic places' }),
      credentials: 'same-origin',
      signal: undefined,
    })
  })

  it('sends a fenced rename\'s expected name; an unfenced rename sends none', async () => {
    const fetch = vi.fn(async () => Response.json({
      extractionSchema: { extractionSchemaId: SCHEMA, name: 'Historic places', createdAt: revision.createdAt },
    }))
    vi.stubGlobal('fetch', fetch)

    await renameExtractionSchema(PROJECT, SCHEMA, 'Historic places', undefined, 'Extraction Template')
    expect(JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      projectContextId: PROJECT, name: 'Historic places', expectedName: 'Extraction Template',
    })
  })

  it('initializes, lists, gets, and appends through validated same-origin DTOs', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ revision }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ revisions: [{ ...revision, recordDescription: undefined, schemaNodes: undefined, summary: 'Initial template' }] }))
      .mockResolvedValueOnce(Response.json({ revision }))
      .mockResolvedValueOnce(Response.json({ revision }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)

    expect((await initializeSchemaRevision(PROJECT, definition)).revisionNumber).toBe(1)
    expect(await listSchemaRevisions(PROJECT, SCHEMA, 20)).toHaveLength(1)
    expect((await getSchemaRevision(PROJECT, SCHEMA, REVISION)).schemaNodes).toEqual(revision.schemaNodes)
    expect((await appendSchemaRevision(PROJECT, SCHEMA, 0, definition)).revisionNumber).toBe(1)
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST' })
    expect(
      fetch.mock.calls.every(([, init]) => init.credentials === 'same-origin'),
    ).toBe(true)
    expect(fetch.mock.calls[3][1]).toMatchObject({ method: 'POST' })
  })

  it('sends the initial import name in creation and omits an unspecified name', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ revision }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    await createExtractionSchema(PROJECT, definition, 'Workbook')
    await createExtractionSchema(PROJECT, definition)
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]))
      .toEqual([
        ['/api/extraction-schemas', 'POST', { projectContextId: PROJECT, ...definition, name: 'Workbook' }],
        ['/api/extraction-schemas', 'POST', { projectContextId: PROJECT, ...definition }],
      ])
  })

  it('writes a revision’s source declaration only when the write names one', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ revision }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    const excerpted = { complete: false as const, sourceCharacters: 900, omitted: [{ page: 2, start: 400, end: 500 }] }

    await initializeSchemaRevision(PROJECT, definition, excerpted)
    await appendSchemaRevision(PROJECT, SCHEMA, 1, definition, null)
    await appendSchemaRevision(PROJECT, SCHEMA, 2, definition)

    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body))
    expect(bodies.map((body) => body.sourceCoverage)).toEqual([excerpted, null, undefined])
    expect(bodies[2]).not.toHaveProperty('sourceCoverage')
  })

  it('writes a record scope only when the write chooses one, and never a caller’s null', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ revision }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)

    await initializeSchemaRevision(PROJECT, definition, undefined, undefined, 'document')
    await initializeSchemaRevision(PROJECT, definition)
    await appendSchemaRevision(PROJECT, SCHEMA, 1, definition, undefined, undefined, 'records')
    // A whole revision passed as the definition keeps its own scope (here null) out of the request.
    await appendSchemaRevision(PROJECT, SCHEMA, 2, { ...revision, recordScope: null } as typeof definition)

    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body))
    expect(bodies.map((body) => body.recordScope)).toEqual(['document', undefined, 'records', undefined])
    expect(bodies[1]).not.toHaveProperty('recordScope')
    expect(bodies[3]).not.toHaveProperty('recordScope')
    expect(Object.keys(bodies[3]).sort()).toEqual(
      ['expectedRevisionNumber', 'extractionSchemaId', 'projectContextId', 'recordDescription', 'schemaNodes'],
    )
  })

  it('preserves the winning head on a conflict', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({
      error: { code: 'revision_conflict', message: 'changed', details: { currentRevision: revision } },
    }, { status: 409 })))

    await expect(appendSchemaRevision(PROJECT, SCHEMA, 0, definition)).rejects.toMatchObject({
      currentRevision: revision,
    })
    await expect(appendSchemaRevision(PROJECT, SCHEMA, 0, definition)).rejects.toBeInstanceOf(SchemaRevisionConflictError)
  })

  it('awaits pending tracked writes and disposal tokens before reads, including failing writes', async () => {
    const deferred = Promise.withResolvers<void>()
    trackSchemaWrite(PROJECT, deferred.promise)

    const fetch = vi.fn().mockResolvedValue(
      Response.json({ extractionSchemas: [] }),
    )
    vi.stubGlobal('fetch', fetch)

    let settled = false
    const read = listExtractionSchemas(PROJECT, 10).then((res) => {
      settled = true
      return res
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(fetch).not.toHaveBeenCalled()

    deferred.reject(new Error('write failed'))
    await expect(read).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledTimes(1)

    // Microtask disposal barrier holds awaitPendingSchemaWrites until finish(write) + write settle.
    const token = beginPendingSchemaDisposal(PROJECT)
    const lateWrite = Promise.withResolvers<void>()
    let barrierDone = false
    const barrier = awaitPendingSchemaWrites(PROJECT).then(() => {
      barrierDone = true
    })
    await Promise.resolve()
    expect(barrierDone).toBe(false)

    token.finish(lateWrite.promise)
    await Promise.resolve()
    expect(barrierDone).toBe(false)

    lateWrite.resolve()
    await barrier
    expect(barrierDone).toBe(true)
  })

  it('aborts awaitPendingSchemaWrites cleanly without aborting background writes', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      awaitPendingSchemaWrites(PROJECT, preAborted.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })

    const write = Promise.withResolvers<void>()
    let writeSettled = false
    void trackSchemaWrite(PROJECT, write.promise).then(() => {
      writeSettled = true
    })

    const abort = new AbortController()
    const waiting = awaitPendingSchemaWrites(PROJECT, abort.signal)
    abort.abort()

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(writeSettled).toBe(false)

    write.resolve()
    await Promise.resolve()
    expect(writeSettled).toBe(true)
    await expect(awaitPendingSchemaWrites(PROJECT)).resolves.toBeUndefined()
  })

  it('routes mutation events and ref-counts a single deduped focus/visibility listener', async () => {
    const OTHER_PROJECT = '51000000-0000-4000-8000-000000000002'
    const events: string[] = []
    const otherEvents: string[] = []
    const globalEvents: string[] = []

    const unsubA = subscribeProjectSchemaSync(PROJECT, (event) => {
      events.push(event.kind)
    })
    const unsubOther = subscribeProjectSchemaSync(OTHER_PROJECT, (event) => {
      otherEvents.push(event.kind)
    })
    const unsubGlobal = subscribeProjectSchemaSync(null, (event) => {
      globalEvents.push(`${event.projectContextId ?? 'all'}:${event.kind}`)
    })

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-01T12:00:00.000Z'))

    // Rapid visibilitychange (visible) + window.focus dedupe to one notification per subscriber.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(events).toEqual([])

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    expect(events).toEqual(['focus'])
    expect(otherEvents).toEqual(['focus'])
    expect(globalEvents).toEqual(['all:focus'])

    vi.advanceTimersByTime(100)
    window.dispatchEvent(new Event('focus'))
    expect(events).toEqual(['focus', 'focus'])
    vi.useRealTimers()

    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ revision }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ revision }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ revision }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({
          batchSchemaSuggestion: {
            batchSchemaSuggestionId: '51000000-0000-4000-8008-000000000001',
            projectContextId: PROJECT,
            selectionKey: 'a'.repeat(64),
            attempt: 1,
            executionStatus: 'COMPLETED',
            phase: 'READY',
            sourceKind: 'DOCUMENTS',
            columnFieldMapping: null,
            projectSpreadsheetVersionId: null,
            proposal: definition,
            sourceCoverage: null,
            failure: null,
            savedSchema: {
              extractionSchemaId: SCHEMA,
              schemaRevisionId: REVISION,
            },
            createdAt: revision.createdAt,
            sources: [],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          batchSchemaSuggestion: {
            batchSchemaSuggestionId: '51000000-0000-4000-8008-000000000002',
            projectContextId: PROJECT,
            selectionKey: 'b'.repeat(64),
            attempt: 1,
            executionStatus: 'COMPLETED',
            phase: 'READY',
            sourceKind: 'SPREADSHEET',
            columnFieldMapping: null,
            projectSpreadsheetVersionId: null,
            proposal: definition,
            sourceCoverage: null,
            failure: null,
            savedSchema: null,
            createdAt: revision.createdAt,
            sources: [],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          schemaRevisionId: REVISION,
          stabilisedAt: '2026-08-02T12:00:00.000Z',
        }),
      )
    vi.stubGlobal('fetch', fetch)

    await initializeSchemaRevision(PROJECT, definition)
    await appendSchemaRevision(PROJECT, SCHEMA, 1, definition)
    await createExtractionSchema(PROJECT, definition, 'Places')
    await deleteExtractionSchema(PROJECT, SCHEMA)
    await applyBatchSchemaSuggestion(PROJECT, '51000000-0000-4000-8008-000000000001')
    await createSpreadsheetBatchSchemaSuggestion(PROJECT)
    await stabiliseSchemaRevision({ projectContextId: PROJECT, schemaRevisionId: REVISION })
    notifySchemaMutation({ projectContextId: OTHER_PROJECT, kind: 'deleted', extractionSchemaId: SCHEMA })

    expect(events).toEqual([
      'focus',
      'focus',
      'created',
      'revision',
      'created',
      'deleted',
      'created',
      'created',
      'stabilised',
    ])
    expect(otherEvents).toEqual(['focus', 'focus', 'deleted'])

    unsubA()
    unsubOther()
    unsubGlobal()

    // Listeners detached after last subscriber leaves.
    window.dispatchEvent(new Event('focus'))
    expect(events).toHaveLength(9)
  })

  it('fetches current schema head with or without extractionSchemaId and handles 404/empty cleanly', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/extraction-schemas?')) {
        return Response.json({
          extractionSchemas: [
            {
              extractionSchemaId: SCHEMA,
              name: 'Places',
              createdAt: revision.createdAt,
              currentRevision: {
                schemaRevisionId: REVISION,
                revisionNumber: 1,
                origin: 'researcher-edit',
                createdAt: revision.createdAt,
              },
            },
          ],
        })
      }
      if (url.startsWith('/api/schema-revisions?')) {
        return Response.json({
          revisions: [
            {
              ...revision,
              recordDescription: undefined,
              schemaNodes: undefined,
              summary: 'Initial',
            },
          ],
        })
      }
      if (url.startsWith(`/api/schema-revisions/${REVISION}?`)) {
        return Response.json({ revision })
      }
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)

    await expect(fetchCurrentSchemaHead(PROJECT, SCHEMA)).resolves.toEqual({
      revision,
      name: 'Places',
    })
    await expect(fetchCurrentSchemaHead(PROJECT, null)).resolves.toEqual({
      revision,
      name: 'Places',
    })

    // Missing schema or 404 returns null cleanly.
    await expect(
      fetchCurrentSchemaHead(PROJECT, '51000000-0000-4000-8003-999999999999'),
    ).resolves.toBeNull()

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status: 404 })),
    )
    await expect(fetchCurrentSchemaHead(PROJECT, SCHEMA)).resolves.toBeNull()
    await expect(fetchCurrentSchemaHead(PROJECT, null)).resolves.toBeNull()
  })
})
