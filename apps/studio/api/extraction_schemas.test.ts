import { describe, expect, it, vi } from 'vitest'
import type {
  ExtractionSchemaSummary,
  ResearcherProjectStore,
} from '../../../packages/db/src/project-store.js'
import { extractionSchemaListResponseSchema } from '../shared/schemaRevision.contract.js'
import type { ModelOperationClient } from './_model_operation.js'
import {
  createDeleteExtractionSchema,
  createGetExtractionSchemas,
  createPatchExtractionSchema,
  createPostExtractionSchema,
} from './extraction_schemas.js'

const PROJECT = '51000000-0000-4000-8000-000000000001'
const SCHEMA = '51000000-0000-4000-8003-000000000001'
const REVISION = '51000000-0000-4000-8004-000000000001'
const schemas: ExtractionSchemaSummary[] = [
  {
    extractionSchemaId: SCHEMA,
    name: 'Places',
    createdAt: new Date('2026-08-01T11:00:00Z'),
    currentRevision: {
      schemaRevisionId: REVISION,
      revisionNumber: 2,
      origin: 'researcher-edit',
      createdAt: new Date('2026-08-01T12:00:00Z'),
    },
  },
]

function handler(
  listExtractionSchemas: ResearcherProjectStore['listExtractionSchemas'] = vi.fn(
    async () => schemas,
  ),
) {
  return {
    GET: createGetExtractionSchemas({ listExtractionSchemas }),
    listExtractionSchemas,
  }
}

describe('GET /api/extraction-schemas', () => {
  it('lists bounded project-owned schemas without their trees', async () => {
    const fixture = handler()
    const response = await fixture.GET(
      new Request(
        `http://test/api/extraction-schemas?projectContextId=${PROJECT}&limit=10`,
      ),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(extractionSchemaListResponseSchema.parse(body).extractionSchemas).toEqual([
      expect.objectContaining({
        extractionSchemaId: SCHEMA,
        name: 'Places',
        currentRevision: expect.objectContaining({ revisionNumber: 2 }),
      }),
    ])
    expect(JSON.stringify(body)).not.toContain('schemaTree')
    expect(fixture.listExtractionSchemas).toHaveBeenCalledWith(PROJECT, 10)
    const page = (offset: string) => fixture.GET(
      new Request(`http://test/api/extraction-schemas?projectContextId=${PROJECT}&limit=10&offset=${offset}`),
    )
    expect((await page('20')).status).toBe(200)
    expect(fixture.listExtractionSchemas).toHaveBeenLastCalledWith(PROJECT, 10, 20)
    for (const offset of ['-1', '1.2', '', '2147483648']) expect((await page(offset)).status).toBe(422)
    expect(fixture.listExtractionSchemas).toHaveBeenCalledTimes(2)
  })

  it('validates the project and limit, distinguishes missing projects, and sanitizes failures', async () => {
    const valid = (suffix = '') =>
      new Request(
        `http://test/api/extraction-schemas?projectContextId=${PROJECT}${suffix}`,
      )
    expect((await handler().GET(new Request('http://test/api/extraction-schemas'))).status).toBe(422)
    expect((await handler().GET(valid('&limit=51'))).status).toBe(422)
    expect((await handler(vi.fn(async () => null)).GET(valid())).status).toBe(404)
    const unavailable = await handler(
      vi.fn(async () => {
        throw new Error('postgresql://secret')
      }),
    ).GET(valid())
    expect(unavailable.status).toBe(503)
    expect(await unavailable.text()).not.toContain('secret')
  })
})

describe('POST /api/extraction-schemas', () => {
  const definition = {
    recordDescription: 'One record per place.',
    schemaNodes: [{ id: 'place', name: 'place', type: 'string' as const }],
  }
  const request = (body: unknown) =>
    new Request('http://test/api/extraction-schemas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('rejects a template beyond the 4 MiB UTF-8 budget before persistence', async () => {
    const createExtractionSchema = vi.fn(async () => null)
    const POST = createPostExtractionSchema({ createExtractionSchema })
    const response = await POST(request({
      projectContextId: PROJECT,
      ...definition,
      schemaNodes: [{ ...definition.schemaNodes[0], description: 'é'.repeat(2 * 1024 * 1024) }],
    }))
    expect(response.status).toBe(413)
    expect(await response.text()).toContain('4 MiB')
    expect(createExtractionSchema).not.toHaveBeenCalled()
  })

  it.each([undefined, '  Workbook name  '])('creates revision 1 with an optional initial name (%s)', async (name) => {
    const createExtractionSchema = vi.fn(async (_project: string, tree: unknown) => ({
      schemaRevisionId: REVISION,
      extractionSchemaId: SCHEMA,
      revisionNumber: 1,
      origin: 'researcher-edit' as const,
      schemaTree: tree,
      recordScope: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      stabilisedAt: null,
    }))
    const POST = createPostExtractionSchema({ createExtractionSchema })
    const response = await POST(request({ projectContextId: PROJECT, ...definition, ...(name === undefined ? {} : { name }) }))

    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toMatchObject({
      revision: { schemaRevisionId: REVISION, extractionSchemaId: SCHEMA, revisionNumber: 1, ...definition },
    })
    expect(createExtractionSchema).toHaveBeenCalledWith(PROJECT, definition, name?.trim())
  })

  it('refuses invalid requests and answers 404 for a project it does not own', async () => {
    const createExtractionSchema = vi.fn(async () => null)
    const POST = createPostExtractionSchema({ createExtractionSchema })

    expect((await POST(request(definition))).status).toBe(422)
    expect((await POST(request({ projectContextId: PROJECT, extractionSchemaId: SCHEMA, ...definition }))).status).toBe(422)
    for (const name of ['', '   ', 'x'.repeat(513), 42, null])
      expect((await POST(request({ projectContextId: PROJECT, ...definition, name }))).status).toBe(422)
    expect(createExtractionSchema).not.toHaveBeenCalled()
    expect((await POST(request({ projectContextId: PROJECT, ...definition, name: 'Workbook' }))).status).toBe(404)
  })
})

describe('PATCH /api/extraction-schemas/:id', () => {
  const request = (body: unknown, id = SCHEMA) =>
    new Request(`http://test/api/extraction-schemas/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('renames one project-owned schema and returns the acknowledged name', async () => {
    const renameExtractionSchema = vi.fn(async (_project, _schema, name) => ({
      extractionSchemaId: SCHEMA,
      name,
      createdAt: schemas[0].createdAt,
    }))
    const PATCH = createPatchExtractionSchema({ renameExtractionSchema })
    const response = await PATCH(
      request({ projectContextId: PROJECT, name: '  Historic places  ' }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toMatchObject({
      extractionSchema: { extractionSchemaId: SCHEMA, name: 'Historic places' },
    })
    expect(renameExtractionSchema).toHaveBeenCalledWith(
      PROJECT,
      SCHEMA,
      'Historic places',
      undefined,
    )
  })

  // The automatic first name is fenced behind the schema's creation name; a rename it no longer applies to answers the
  // schema's name as it stands, with 200: superseded, not failed.
  it('passes a fence to the store and answers the name as it stands when the fence no longer holds', async () => {
    const renameExtractionSchema = vi.fn(async () => ({
      extractionSchemaId: SCHEMA,
      name: 'Custom',
      createdAt: schemas[0].createdAt,
    }))
    const PATCH = createPatchExtractionSchema({ renameExtractionSchema })
    const response = await PATCH(
      request({ projectContextId: PROJECT, name: 'Beretning', expectedName: 'Extraction Template' }),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      extractionSchema: { extractionSchemaId: SCHEMA, name: 'Custom' },
    })
    expect(renameExtractionSchema).toHaveBeenCalledWith(
      PROJECT,
      SCHEMA,
      'Beretning',
      'Extraction Template',
    )
  })

  it('bounds invalid input, missing schemas, and persistence failures', async () => {
    const missing = createPatchExtractionSchema({
      renameExtractionSchema: vi.fn(async () => null),
    })
    expect((await missing(request({ projectContextId: PROJECT, name: '' }))).status).toBe(422)
    for (const expectedName of ['', '   ', 'x'.repeat(513), 42, null]) {
      const invalid = await missing(request({ projectContextId: PROJECT, name: 'Valid', expectedName }))
      expect(invalid.status, String(expectedName)).toBe(422)
      // The refusal names every field it bounds, the fence included.
      await expect(invalid.json(), String(expectedName)).resolves.toEqual({
        error: {
          code: 'invalid_request',
          message: 'projectContextId and extractionSchemaId must be canonical lowercase UUIDs, and name, and expectedName when given, must be 1 to 512 characters after trimming.',
        },
      })
    }
    expect((await missing(request({ projectContextId: PROJECT, name: 'Valid' }))).status).toBe(404)

    const unavailable = createPatchExtractionSchema({
      renameExtractionSchema: vi.fn(async () => {
        throw new Error('postgresql://secret')
      }),
    })
    const response = await unavailable(
      request({ projectContextId: PROJECT, name: 'Valid' }),
    )
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain('secret')
  })
})

describe('DELETE /api/extraction-schemas/:id', () => {
  const ACCOUNT = '51000000-0000-4000-8009-000000000001'
  const request = (
    id = SCHEMA,
    projectContextId: string | null = PROJECT,
    force = false,
  ) =>
    new Request(
      `http://test/api/extraction-schemas/${id}?${new URLSearchParams({
        ...(projectContextId ? { projectContextId } : {}),
        ...(force ? { force: 'true' } : {}),
      })}`,
      { method: 'DELETE' },
    )
  const finishedGeneration = (n: number) => ({
    workflowID: `suggestion:51000000-0000-4000-8005-00000000000${n}`,
  })
  function operations(found = [finishedGeneration(1), finishedGeneration(2)]) {
    const client = {
      listWorkflows: vi.fn(async () => found),
      deleteWorkflows: vi.fn<(workflowIds: string[]) => Promise<void>>(
        async () => {},
      ),
    }
    return client as unknown as ModelOperationClient & typeof client
  }
  function handlerWith(
    deleteExtractionSchema: ResearcherProjectStore['deleteExtractionSchema'],
    client = operations(),
    owned = true,
  ) {
    return createDeleteExtractionSchema(
      {
        researcherAccountId: ACCOUNT,
        deleteExtractionSchema,
        modelOperationScopeExists: vi.fn(async () => owned),
      },
      () => client,
    )
  }

  it('deletes one project-owned schema with no Extractions', async () => {
    const deleteExtractionSchema = vi.fn(async () => ({
      status: 'deleted' as const,
    }))
    const DELETE = handlerWith(deleteExtractionSchema)
    const response = await DELETE(request())

    expect(response.status).toBe(204)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(deleteExtractionSchema).toHaveBeenCalledWith(PROJECT, SCHEMA, false)
  })

  it('deletes the project\'s finished first generations first, so opening a document does not save one again', async () => {
    const client = operations()
    const deleteExtractionSchema = vi.fn(async () => {
      expect(client.deleteWorkflows).toHaveBeenCalled()
      return { status: 'deleted' as const }
    })
    await handlerWith(deleteExtractionSchema, client)(request())

    expect(client.listWorkflows).toHaveBeenCalledWith({
      workflow_id_prefix: 'suggestion:',
      attributes: { projectContextId: PROJECT, extractionSchemaId: null },
      authenticatedUser: ACCOUNT,
      status: 'SUCCESS',
      loadInput: false,
      loadOutput: false,
    })
    expect(client.deleteWorkflows).toHaveBeenCalledWith([
      finishedGeneration(1).workflowID,
      finishedGeneration(2).workflowID,
    ])
    expect(deleteExtractionSchema).toHaveBeenCalledOnce()
  })

  it('deletes no workflow when there is none', async () => {
    const client = operations([])
    await handlerWith(
      vi.fn(async () => ({ status: 'deleted' as const })),
      client,
    )(request())
    expect(client.deleteWorkflows).not.toHaveBeenCalled()
  })

  it('leaves the schema when its workflows cannot be cleared', async () => {
    const client = operations()
    client.listWorkflows.mockRejectedValue(new Error('postgresql://secret'))
    const deleteExtractionSchema = vi.fn(async () => ({
      status: 'deleted' as const,
    }))
    const response = await handlerWith(deleteExtractionSchema, client)(
      request(),
    )

    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain('secret')
    expect(deleteExtractionSchema).not.toHaveBeenCalled()
  })

  it('passes force through to the store', async () => {
    const deleteExtractionSchema = vi.fn(async () => ({
      status: 'deleted' as const,
    }))
    const DELETE = handlerWith(deleteExtractionSchema)
    await DELETE(request(SCHEMA, PROJECT, true))

    expect(deleteExtractionSchema).toHaveBeenCalledWith(PROJECT, SCHEMA, true)
  })

  it('returns distinct 409 code when surviving cross-schema Extractions reference this template (R2-18)', async () => {
    const DELETE = handlerWith(
      vi.fn(async () => ({ status: 'referenced_by_other_extractions' as const, adoptedCount: 1 })),
    )
    const response = await DELETE(request(SCHEMA, PROJECT, false))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: {
        code: 'extraction_schema_referenced_by_other_extractions',
        message:
          'This template cannot be deleted because 1 Extraction under another template adopted revisions of it that must remain available for their results and history.',
      },
    })

    // R17-4: Pending-only references direct researchers to Discard changes instead of deleting the Extraction
    const DELETE_PENDING = handlerWith(
      vi.fn(async () => ({ status: 'referenced_by_pending_extractions' as const, pendingCount: 1 })),
    )
    const pendingResponse = await DELETE_PENDING(request(SCHEMA, PROJECT, false))
    expect(pendingResponse.status).toBe(409)
    expect(await pendingResponse.json()).toEqual({
      error: {
        code: 'extraction_schema_pending_in_extractions',
        message:
          '1 Extraction has unapplied pending changes pointing to this template. Open that Extraction and use Discard changes, then delete this template.',
      },
    })

    // R18-3 + R20-8: Mixed adopted + pending-only references explain why adopted revisions must stay available
    // and retain the Discard changes instruction for pending-only references (without prescribing unavailable deletion).
    const DELETE_MIXED = handlerWith(
      vi.fn(async () => ({
        status: 'referenced_by_adopted_and_pending_extractions' as const,
        adoptedCount: 1,
        pendingCount: 2,
      })),
    )
    const mixedResponse = await DELETE_MIXED(request(SCHEMA, PROJECT, false))
    expect(mixedResponse.status).toBe(409)
    expect(await mixedResponse.json()).toEqual({
      error: {
        code: 'extraction_schema_referenced_by_adopted_and_pending_extractions',
        message:
          'This template cannot be deleted because 1 Extraction under another template adopted revisions of it that must remain available for their results and history. 2 other Extractions have unapplied pending changes pointing to it, which can be cleared with Discard changes.',
      },
    })
  })

  it('refuses invalid ids, missing schemas, and schemas with Extractions', async () => {
    const client = operations()
    const missing = handlerWith(vi.fn(async () => null), client, false)
    expect((await missing(request('not-a-uuid'))).status).toBe(422)
    expect((await missing(request(SCHEMA, null))).status).toBe(422)
    expect((await missing(request())).status).toBe(404)
    // Another account's project names no workflow to delete.
    expect(client.listWorkflows).not.toHaveBeenCalled()

    const blocked = handlerWith(
      vi.fn(async () => ({
        status: 'has_extractions' as const,
      })),
    )
    const response = await blocked(request())
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.error.code).toBe('extraction_schema_has_extractions')
  })

  it('sanitizes persistence failures', async () => {
    const unavailable = handlerWith(
      vi.fn(async () => {
        throw new Error('postgresql://secret')
      }),
    )
    const response = await unavailable(request())
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain('secret')
  })
})
