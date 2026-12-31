import { describe, expect, it, vi } from 'vitest'
import parsedDocument from '../src/assets/parsed_document.v2.json'
import {
  createResearcherProjectStore,
  PROJECT_CONTEXT_NAME_LIMIT,
} from '../../../packages/db/src/project-store.js'
import {
  projectContextWithDocumentsResponseSchema,
  projectContextListResponseSchema,
  projectContextNameLimit,
  projectContextResponseSchema,
} from '../shared/projectContext.contract.js'

import {
  DEMO_PROJECT_ID,
  DEMO_REPRESENTATION_ID,
  projectContextFixture,
} from './project_contexts.fixture.js'
import {
  createGetProjectContexts,
  createProjectContextWrites,
} from './project_contexts.js'

const RESEARCHER_ACCOUNT_ID = '00000000-0000-4000-8000-000000000043'

/** Every Project Context write sends the same JSON name body. */
function write(url: string, method: 'POST' | 'PATCH', name: string): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  })
}

describe('Project Context routes', () => {
  it('lists every project by default while preserving an explicitly requested limit', async () => {
    const fixture = projectContextFixture()
    const [first] = await fixture.listProjectContexts()
    const projects = Array.from({length: 51}, (_, index) => ({...first,
      projectContextId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`}))
    const listProjectContexts = vi.fn(async (limit?: number) => projects.slice(0, limit))
    const GET = createGetProjectContexts({...fixture, listProjectContexts})
    const response = await GET(new Request('http://test/api/project-contexts'))
    const body = projectContextListResponseSchema.parse(await response.json())
    expect(body.projectContexts).toHaveLength(51)
    expect(body.projectContexts.at(-1)?.projectContextId).toBe(projects.at(-1)?.projectContextId)
    expect(listProjectContexts).toHaveBeenLastCalledWith(undefined)
    const limited = await GET(new Request('http://test/api/project-contexts?limit=20'))
    expect((await limited.json()).projectContexts).toHaveLength(20)
  })

  it('shares one name limit between the contract and durable storage', () => {
    expect(projectContextNameLimit).toBe(PROJECT_CONTEXT_NAME_LIMIT)
  })

  it('returns no-store list and detail DTOs, and bounds invalid input', async () => {
    const store = projectContextFixture()
    const readArtifact = vi.fn(async () => ({
      bytes: new TextEncoder().encode(JSON.stringify(parsedDocument)),
      mediaType: 'application/json',
    }))
    const GET = createGetProjectContexts(store, readArtifact)
    const list = await GET(
      new Request('http://test/api/project-contexts?limit=1'),
    )
    expect(list.headers.get('cache-control')).toBe('no-store')
    const listBody = await list.json()
    expect(projectContextListResponseSchema.parse(listBody)).toMatchObject({
      projectContexts: [
        {
          projectContextId: DEMO_PROJECT_ID,
          sourceDocumentCount: 1,
          // The per-project summary is part of the shipped list contract.
          summary: {
            phase: 'schema',
            extractionCount: 0,
            extractedSourceDocumentCount: 0,
            reviewedSourceDocumentCount: 0,
            staleSourceDocumentCount: 0,
            pendingExtractionSourceDocumentCount: 1,
            currentSchemaRevisionId: null,
            lastActivityAt: '2026-07-31T12:01:00.000Z',
            runningBatch: null,
          },
        },
      ],
      // Latest persisted events ride the same list read for the home page.
      recentActivity: [
        {
          kind: 'extraction_appended',
          projectContextId: DEMO_PROJECT_ID,
          occurredAt: '2026-07-31T12:03:00.000Z',
        },
      ],
    })
    const detail = await GET(
      new Request(`http://test/api/project-contexts/${DEMO_PROJECT_ID}`),
    )
    expect(detail.headers.get('cache-control')).toBe('no-store')
    const detailBody = await detail.json()
    expect(
      projectContextWithDocumentsResponseSchema.parse(detailBody),
    ).toMatchObject({
      sourceDocuments: [
        {
          name: 'Beretning_Elmbrooke_8_13.pdf',
          pageCount: parsedDocument.page_count,
          sourceRepresentationRevisionId: DEMO_REPRESENTATION_ID,
        },
      ],
    })
    const invalid = await GET(
      new Request('http://test/api/project-contexts?limit=0'),
    )
    expect(invalid.status).toBe(422)
    expect(invalid.headers.get('cache-control')).toBe('no-store')
    await expect(invalid.json()).resolves.toEqual({
      error: {
        code: 'invalid_request',
        message: 'limit must be an integer from 1 to 50.',
      },
    })
    const invalidId = await GET(
      new Request('http://test/api/project-contexts/NOT-A-UUID'),
    )
    expect(invalidId.status).toBe(422)
    const missing = await GET(
      new Request(
        'http://test/api/project-contexts/00000000-0000-4000-8000-000000000046',
      ),
    )
    expect(missing.status).toBe(404)
    expect(readArtifact).toHaveBeenCalledOnce()
  })

  it('bounds persistence failures without exposing their details', async () => {
    const GET = createGetProjectContexts({
      async listProjectContexts() {
        throw new Error('postgresql://secret')
      },
      async getProjectContextWithDocuments() {
        throw new Error('/private/database/path')
      },
    })
    for (const url of [
      'http://test/api/project-contexts',
      `http://test/api/project-contexts/${DEMO_PROJECT_ID}`,
    ]) {
      const response = await GET(new Request(url))
      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      await expect(response.json()).resolves.toEqual({
        error: {
          code: 'persistence_unavailable',
          message: 'Project Context storage is unavailable.',
        },
      })
    }
  })

  it('retries store reads after a failure', async () => {
    const fixture = projectContextFixture()
    const listProjectContexts = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockImplementation((limit) => fixture.listProjectContexts(limit))
    const GET = createGetProjectContexts({ ...fixture, listProjectContexts })

    expect(
      (await GET(new Request('http://test/api/project-contexts'))).status,
    ).toBe(503)
    expect(
      (await GET(new Request('http://test/api/project-contexts'))).status,
    ).toBe(200)
  })

  it('creates, renames, and permanently deletes one Project Context', async () => {
    const created = {
      projectContextId: '00000000-0000-4000-8000-000000000047',
      name: 'Elmbrooke, TAK 9356',
      createdAt: new Date('2026-08-11T09:00:00.000Z'),
    }
    const deleteProjectContext = vi.fn(
      async (projectContextId: string) => projectContextId === DEMO_PROJECT_ID,
    )
    const cancelWork = vi.fn(async () => {})
    const { POST, PATCH, DELETE } = createProjectContextWrites({
      async createProjectContext(name) {
        return { ...created, name }
      },
      async renameProjectContext(projectContextId, name) {
        return projectContextId === DEMO_PROJECT_ID
          ? { ...created, projectContextId, name }
          : null
      },
      deleteProjectContext,
    }, cancelWork)

    const create = await POST(
      write('http://test/api/project-contexts', 'POST', '  Trimmed  '),
    )
    expect(create.status).toBe(201)
    expect(create.headers.get('cache-control')).toBe('no-store')
    expect(
      projectContextResponseSchema.parse(await create.json()).projectContext,
    ).toMatchObject({ name: 'Trimmed' })

    const rename = await PATCH(
      write(
        `http://test/api/project-contexts/${DEMO_PROJECT_ID}`,
        'PATCH',
        'Renamed',
      ),
    )
    expect(rename.status).toBe(200)
    expect(
      projectContextResponseSchema.parse(await rename.json()).projectContext,
    ).toMatchObject({ projectContextId: DEMO_PROJECT_ID, name: 'Renamed' })

    const remove = await DELETE(
      new Request(`http://test/api/project-contexts/${DEMO_PROJECT_ID}`, {
        method: 'DELETE',
      }),
    )
    expect(remove.status).toBe(204)
    expect(remove.headers.get('cache-control')).toBe('no-store')
    expect(deleteProjectContext).toHaveBeenCalledWith(DEMO_PROJECT_ID)
    expect(cancelWork).toHaveBeenCalledWith({ projectContextId: DEMO_PROJECT_ID })
  })

  it('bounds invalid writes, unknown owners, and persistence failures', async () => {
    const { POST, PATCH, DELETE } = createProjectContextWrites({
      async createProjectContext() {
        throw new Error('postgresql://secret')
      },
      async renameProjectContext() {
        return null
      },
      async deleteProjectContext() {
        return false
      },
    })

    for (const name of ['', '   ', 'x'.repeat(projectContextNameLimit + 1)]) {
      const invalid = await POST(
        write('http://test/api/project-contexts', 'POST', name),
      )
      expect(invalid.status).toBe(422)
      await expect(invalid.json()).resolves.toEqual({
        error: {
          code: 'invalid_request',
          message: `name must be 1 to ${projectContextNameLimit} characters after trimming.`,
        },
      })
    }
    const unnamed = await POST(
      new Request('http://test/api/project-contexts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Not a name' }),
      }),
    )
    expect(unnamed.status).toBe(422)
    expect(
      (
        await PATCH(
          write('http://test/api/project-contexts/NOT-A-UUID', 'PATCH', 'Name'),
        )
      ).status,
    ).toBe(422)
    expect(
      (
        await PATCH(
          write(
            `http://test/api/project-contexts/${DEMO_PROJECT_ID}`,
            'PATCH',
            'Name',
          ),
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await DELETE(
          new Request(`http://test/api/project-contexts/${DEMO_PROJECT_ID}`, {
            method: 'DELETE',
          }),
        )
      ).status,
    ).toBe(404)

    const failed = await POST(
      write('http://test/api/project-contexts', 'POST', 'Elmbrooke'),
    )
    expect(failed.status).toBe(503)
    expect(failed.headers.get('cache-control')).toBe('no-store')
    await expect(failed.json()).resolves.toEqual({
      error: {
        code: 'persistence_unavailable',
        message: 'Project Context storage is unavailable.',
      },
    })

    const persistenceFailure = async () => {
      throw new Error('postgresql://secret')
    }
    const writes = createProjectContextWrites({
      createProjectContext: persistenceFailure,
      renameProjectContext: persistenceFailure,
      deleteProjectContext: persistenceFailure,
    })
    for (const response of [
      await writes.PATCH(
        write(
          `http://test/api/project-contexts/${DEMO_PROJECT_ID}`,
          'PATCH',
          'Elmbrooke',
        ),
      ),
      await writes.DELETE(
        new Request(`http://test/api/project-contexts/${DEMO_PROJECT_ID}`, {
          method: 'DELETE',
        }),
      ),
    ]) {
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toEqual({
        error: {
          code: 'persistence_unavailable',
          message: 'Project Context storage is unavailable.',
        },
      })
    }
  })


  it('orders database reads by created time and document identity', async () => {
    const createdAt = { asc: vi.fn(), desc: vi.fn() }
    const id = { asc: vi.fn(), desc: vi.fn() }
    const collection = {
      select: vi.fn(),
      orderBy: vi.fn(
        (
          order: Array<
            (fields: { createdAt: typeof createdAt; id: typeof id }) => unknown
          >,
        ) => {
          order.forEach((item) => item({ createdAt, id }))
          return collection
        },
      ),
      where: vi.fn(),
      take: vi.fn(),
      all: vi.fn(async () => []),
      first: vi.fn(async () => ({
        id: DEMO_PROJECT_ID,
        name: 'Project',
        createdAt: new Date(),
      })),
    }
    collection.select.mockReturnValue(collection)
    collection.where.mockReturnValue(collection)
    collection.take.mockReturnValue(collection)
    const store = createResearcherProjectStore(RESEARCHER_ACCOUNT_ID, {
      orm: {
        public: { ProjectContext: collection, SourceDocument: collection },
      },
    } as never)
    await store.listProjectContexts(20)
    await store.getProjectContextWithDocuments(DEMO_PROJECT_ID)
    expect(collection.orderBy).toHaveBeenCalledTimes(2)
    expect(createdAt.desc).toHaveBeenCalledOnce()
    expect(createdAt.asc).toHaveBeenCalledOnce()
    expect(id.desc).toHaveBeenCalledOnce()
    expect(id.asc).toHaveBeenCalledOnce()
    expect(collection.take).toHaveBeenCalledWith(20)
    expect(collection.first).toHaveBeenCalledWith({
      id: DEMO_PROJECT_ID,
      researcherAccountId: RESEARCHER_ACCOUNT_ID,
    })
  })

  it('opts into the actual batch of each template without changing older clients or borrowing another estimate', async () => {
    const fixture = projectContextFixture()
    const [base] = await fixture.listProjectContexts()
    const batch = '00000000-0000-4000-8000-000000000022'
    const paused = '00000000-0000-4000-8000-000000000011'
    const summary = { ...base!.summary,
      runningBatch: { batchExtractionId: batch, completedMemberCount: 1, memberCount: 2 } }
    const project = { ...base!, summary, templateSummaries: [
      { extractionSchemaId: '00000000-0000-4000-8000-000000000033', name: 'Letters', revisionNumber: 1, summary },
      { extractionSchemaId: '00000000-0000-4000-8000-000000000044', name: 'Books', revisionNumber: 2,
        summary: { ...base!.summary, runningBatch: { ...summary.runningBatch, batchExtractionId: paused, paused: true as const } } },
    ] }
    const GET = createGetProjectContexts({ ...fixture, listProjectContexts: async () => [project] }, undefined,
      async () => new Map([[DEMO_PROJECT_ID, { estimatedCompletionAt: '2026-07-31T12:15:00.000Z', estimateBasis: 'progress' as const }]]))
    const read = async (headers?: HeadersInit) => {
      const response = await GET(new Request('http://test/api/project-contexts', { headers }))
      return projectContextListResponseSchema.parse(await response.json()).projectContexts[0]!
    }
    const legacy = await read()
    expect(legacy.summary.runningBatch).not.toHaveProperty('batchExtractionId')
    for (const template of legacy.templateSummaries!) expect(template.summary.runningBatch).not.toHaveProperty('batchExtractionId')
    const listed = await read({ 'X-FREE-Running-Batch-Id': '1' })
    expect(listed.summary.runningBatch).toMatchObject({ batchExtractionId: batch, estimateBasis: 'progress' })
    expect(listed.templateSummaries![0]!.summary.runningBatch).toEqual(listed.summary.runningBatch)
    expect(listed.templateSummaries![1]!.summary.runningBatch).toEqual({
      batchExtractionId: paused, completedMemberCount: 1, memberCount: 2, estimateBasis: 'paused', estimatedCompletionAt: null,
    })
  })

  it('enriches runningBatch with optional ETA when DBOS enrichment is provided and degrades gracefully on failure', async () => {
    const fixture = projectContextFixture()
    const [base] = await fixture.listProjectContexts()
    const batchId = '00000000-0000-4000-8000-000000000099'
    const runningProject = {
      ...base!,
      summary: {
        ...base!.summary,
        runningBatch: { batchExtractionId: batchId, completedMemberCount: 1, memberCount: 4 },
      },
    }
    const store = {
      ...fixture,
      listProjectContexts: vi.fn(async () => [runningProject]),
    }

    const enrich = vi.fn(async () =>
      new Map([
        [
          DEMO_PROJECT_ID,
          {
            estimatedCompletionAt: '2026-07-31T12:15:00.000Z',
            estimateBasis: 'calibration' as const,
          },
        ],
      ]),
    )
    const GET = createGetProjectContexts(store, undefined, enrich)
    const enriched = projectContextListResponseSchema.parse(
      await (await GET(new Request('http://test/api/project-contexts'))).json(),
    )
    expect(enrich).toHaveBeenCalledWith([runningProject])
    expect(enriched.projectContexts[0]?.summary.runningBatch).toEqual({
      completedMemberCount: 1,
      memberCount: 4,
      estimatedCompletionAt: '2026-07-31T12:15:00.000Z',
      estimateBasis: 'calibration',
    })

    // Paused runningBatch reports null estimatedCompletionAt and 'paused' basis
    const GETPaused = createGetProjectContexts(
      store,
      undefined,
      vi.fn(async () =>
        new Map([
          [
            DEMO_PROJECT_ID,
            {
              estimatedCompletionAt: null,
              estimateBasis: 'paused' as const,
            },
          ],
        ]),
      ),
    )
    const paused = projectContextListResponseSchema.parse(
      await (await GETPaused(new Request('http://test/api/project-contexts'))).json(),
    )
    expect(paused.projectContexts[0]?.summary.runningBatch).toEqual({
      completedMemberCount: 1,
      memberCount: 4,
      estimatedCompletionAt: null,
      estimateBasis: 'paused',
    })

    // Graceful fallback when DBOS enrichment throws (internal batchExtractionId stays stripped)
    const GETFallback = createGetProjectContexts(
      store,
      undefined,
      vi.fn(async () => {
        throw new Error('DBOS unavailable')
      }),
    )
    const fallback = projectContextListResponseSchema.parse(
      await (await GETFallback(new Request('http://test/api/project-contexts'))).json(),
    )
    expect(fallback.projectContexts[0]?.summary.runningBatch).toEqual({
      completedMemberCount: 1,
      memberCount: 4,
    })
  })
})
