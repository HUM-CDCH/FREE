import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResearcherProjectStore, SchemaRevisionRecord } from '../../../packages/db/src/project-store.js'
import type { ModelOperationClient } from './_model_operation.js'
import { createPostEditSchema } from './edit_schema.js'
import { formChatMessage } from './_schema_edit.js'

it.each(['instruction', 'message'] as const)('counts %s at the 20,000 character boundary after multipart encoding', async name => {
  const multiline = 'a'.repeat(9999) + '\n' + 'b'.repeat(10000)
  const encoded = (text: string) => {
    const body = new FormData()
    body.set(name, text)
    return new Request('https://studio.example/', { method: 'POST', body }).formData()
  }
  expect(formChatMessage(await encoded(multiline), name)).toBe(multiline)
  const tooLong = await encoded(multiline + 'x')
  expect(() => formChatMessage(tooLong, name)).toThrow(/20,000/)
})

const ACCOUNT = '51000000-0000-4000-8009-000000000001'
const PROJECT = '51000000-0000-4000-8000-000000000001'
const DOCUMENT = '51000000-0000-4000-8001-000000000001'
const SOURCE_REVISION = '51000000-0000-4000-8002-000000000001'
const SCHEMA = '51000000-0000-4000-8003-000000000001'
const SCHEMA_REVISION = '51000000-0000-4000-8004-000000000001'
const OPERATION = '51000000-0000-4000-8009-0000000000f1'
const revision: SchemaRevisionRecord = {
  schemaRevisionId: SCHEMA_REVISION, extractionSchemaId: SCHEMA, revisionNumber: 1, origin: 'researcher-edit',
  schemaTree: { recordDescription: 'One report.', schemaNodes: [] }, recordScope: 'document', createdAt: new Date('2026-08-01T12:00:00.000Z'),
  stabilisedAt: null,
}
const PROPOSED = { status: 'proposed', fields: {}, additions: [], issues: [] }
type Store = Pick<ResearcherProjectStore, 'researcherAccountId' | 'getSourceRepresentation' | 'getSchemaRevision' | 'getTemplateRecoveryScope'>

function store(overrides: Partial<Store> = {}): Store {
  return {
    researcherAccountId: ACCOUNT,
    getSourceRepresentation: vi.fn(async () => ({ artifactReference: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), sourceDocumentId: DOCUMENT })),
    getSchemaRevision: vi.fn(async () => revision),
    getTemplateRecoveryScope: vi.fn(async () => ({ templateRecoveryId: null })),
    ...overrides,
  }
}

function operations(output: unknown = { ok: true, baseSchemaRevisionId: SCHEMA_REVISION, response: PROPOSED }) {
  const enqueued: { options: Record<string, unknown>; input: unknown }[] = []
  const client = {
    enqueue: vi.fn(async (options: Record<string, unknown>, input: unknown) => { enqueued.push({ options, input }); return {} as never }),
    getWorkflow: vi.fn(async () => {
      const last = enqueued.at(-1)
      return last ? { ...last.options, createdAt: 1, input: [last.input] } : undefined
    }),
    listWorkflows: vi.fn(async () => enqueued.slice(-1).map(({ options }) => ({ ...options, createdAt: 1, status: 'SUCCESS', output }))),
    cancelWorkflow: vi.fn(async () => {}),
    deleteWorkflows: vi.fn(async () => {}),
  }
  return { enqueued, client: client as unknown as ModelOperationClient & typeof client }
}

function form(fields: Record<string, string>): Request {
  const body = new FormData()
  for (const [name, value] of Object.entries(fields)) body.append(name, value)
  return new Request('http://local.test/api/edit_schema', { method: 'POST', body })
}
const base = {
  project_context_id: PROJECT, extraction_schema_id: SCHEMA, schema_revision_id: SCHEMA_REVISION,
  operation_id: OPERATION, instruction: 'Rename title to heading',
}

afterEach(() => vi.restoreAllMocks())

describe('POST /api/edit_schema', () => {
  it('withholds a standalone proposal when its template is deleted while the model answers', async () => {
    const owned = store()
    vi.mocked(owned.getSchemaRevision).mockResolvedValueOnce(revision).mockResolvedValue(null)
    const { client } = operations()
    const result = await createPostEditSchema(owned, () => client)(form(base))
    expect(result.status).toBe(404)
    expect(await result.json()).not.toHaveProperty('fields')
  })

  it('withholds the proposed edit if its PDF disappeared while the model was answering', async () => {
    const owned = store()
    vi.mocked(owned.getSourceRepresentation).mockResolvedValueOnce({
      artifactReference: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), sourceDocumentId: DOCUMENT,
    }).mockResolvedValue(null)
    const { client } = operations()
    const result = await createPostEditSchema(owned, () => client)(form({ ...base, source_representation_revision_id: SOURCE_REVISION }))
    expect(result.status).toBe(404)
    expect(await result.json()).not.toHaveProperty('fields')
  })

  it('starts edit:<operation_id> with the owner, project and schema attributes, and the source keys only for a document-grounded edit', async () => {
    const grounded = operations()
    const owned = store()
    expect((await createPostEditSchema(owned, () => grounded.client)(form({ ...base, source_representation_revision_id: SOURCE_REVISION }))).status).toBe(200)
    expect(vi.mocked(owned.getSchemaRevision).mock.calls).toEqual([
      [PROJECT, SCHEMA, SCHEMA_REVISION], [PROJECT, SCHEMA, SCHEMA_REVISION],
    ])
    expect(vi.mocked(owned.getSourceRepresentation).mock.calls).toEqual([[PROJECT, SOURCE_REVISION], [PROJECT, SOURCE_REVISION]])
    expect(grounded.enqueued).toEqual([{
      options: {
        queueName: 'studio', workflowName: 'proposeSchemaEdit', workflowID: `edit:${OPERATION}`, authenticatedUser: ACCOUNT,
        attributes: { admissionOrder: 1, projectContextId: PROJECT, extractionSchemaId: SCHEMA, sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: SOURCE_REVISION },
      },
      input: {
        operationId: OPERATION, owner: ACCOUNT, projectContextId: PROJECT, extractionSchemaId: SCHEMA, baseSchemaRevisionId: SCHEMA_REVISION,
        sourceRepresentationRevisionId: SOURCE_REVISION, instruction: 'Rename title to heading', history: [], offer: null, temperature: null,
      },
    }])

    const schemaOnly = operations()
    const noSource = store()
    expect((await createPostEditSchema(noSource, () => schemaOnly.client)(form(base))).status).toBe(200)
    expect(noSource.getSourceRepresentation).not.toHaveBeenCalled()
    expect(schemaOnly.enqueued[0]!.options.attributes).toEqual({ admissionOrder: 1, projectContextId: PROJECT, extractionSchemaId: SCHEMA })
    expect(schemaOnly.enqueued[0]!.input).toMatchObject({ sourceRepresentationRevisionId: null })
  })

  it("answers today's SchemaEditResponse body", async () => {
    const { client } = operations()
    const response = await createPostEditSchema(store(), () => client)(form(base))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(PROPOSED)

    const failure = operations({ ok: false, status: 409, code: 'model_key_required', message: 'Studio does not hold the key.' })
    const failed = await createPostEditSchema(store(), () => failure.client)(form(base))
    expect(failed.status).toBe(409)
    await expect(failed.json()).resolves.toMatchObject({ error: { code: 'model_key_required' } })
  })

  it('accepts 20,000 characters and refuses longer instructions before scheduling a model call', async () => {
    const { client, enqueued } = operations()
    const instruction = 'x'.repeat(20_000)
    const post = createPostEditSchema(store(), () => client)
    expect((await post(form({ ...base, instruction: instruction + 'x' }))).status).toBe(422)
    expect(enqueued).toHaveLength(0)
    expect((await post(form({ ...base, instruction }))).status).toBe(200)
    expect(enqueued[0]?.input).toMatchObject({ instruction })
  })

  it('records the chat history the form sends, and refuses a malformed one with 422', async () => {
    const { enqueued, client } = operations()
    const history = [{ role: 'user', text: 'Which fields hold dates?' }, { role: 'assistant', text: 'None yet.' }]
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, history: JSON.stringify(history) }))).status).toBe(200)
    expect(enqueued[0]!.input).toMatchObject({ history })

    const refused = operations()
    expect((await createPostEditSchema(store(), () => refused.client)(form({ ...base, history: '{"role":"user"}' }))).status).toBe(422)
    expect(refused.enqueued).toEqual([])
  })

  it('records what the chat offered beside the message, and refuses one too long with 422', async () => {
    const { enqueued, client } = operations()
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, offer: 'Run extraction: Run it?' }))).status).toBe(200)
    expect(enqueued[0]!.input).toMatchObject({ offer: 'Run extraction: Run it?' })

    const refused = operations()
    expect((await createPostEditSchema(store(), () => refused.client)(form({ ...base, offer: 'x'.repeat(2_001) }))).status).toBe(422)
    expect(refused.enqueued).toEqual([])
  })

  it('records where the message was said, only when the page names it, and refuses an unknown view with 422', async () => {
    const { enqueued, client } = operations()
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, view: 'results', results: 'true' }))).status).toBe(200)
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, view: 'template', operation_id: '00000000-0000-4000-8000-0000000000aa' }))).status).toBe(200)
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, operation_id: '00000000-0000-4000-8000-0000000000ab' }))).status).toBe(200)
    expect(enqueued.map(({ input }) => (input as { where?: unknown }).where)).toEqual([{ view: 'results', results: true }, { view: 'template', results: false }, undefined])

    const refused = operations()
    expect((await createPostEditSchema(store(), () => refused.client)(form({ ...base, view: 'history' }))).status).toBe(422)
    expect(refused.enqueued).toEqual([])
  })

  it('records a template change the chat decided on as direct, and nothing else as one', async () => {
    const { enqueued, client } = operations()
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, direct: 'true' }))).status).toBe(200)
    expect(enqueued[0]!.input).toMatchObject({ direct: true })
    const plain = operations()
    expect((await createPostEditSchema(store(), () => plain.client)(form({ ...base, direct: 'false' }))).status).toBe(200)
    expect(plain.enqueued[0]!.input).not.toHaveProperty('direct')
  })

  it('a missing operation_id is 422', async () => {
    const { enqueued, client } = operations()
    const without = Object.fromEntries(Object.entries(base).filter(([name]) => name !== 'operation_id'))
    expect((await createPostEditSchema(store(), () => client)(form(without))).status).toBe(422)
    expect((await createPostEditSchema(store(), () => client)(form({ ...base, operation_id: 'not-a-uuid' }))).status).toBe(422)
    expect(enqueued).toEqual([])
  })

  it('a foreign schema revision or source is 404 and starts nothing', async () => {
    const foreignRevision = operations()
    expect((await createPostEditSchema(store({ getSchemaRevision: vi.fn(async () => null) }), () => foreignRevision.client)(form(base))).status).toBe(404)
    expect(foreignRevision.enqueued).toEqual([])

    const foreignSource = operations()
    expect((await createPostEditSchema(store({ getSourceRepresentation: vi.fn(async () => null) }), () => foreignSource.client)(
      form({ ...base, source_representation_revision_id: SOURCE_REVISION }),
    )).status).toBe(404)
    expect(foreignSource.enqueued).toEqual([])
  })
})
