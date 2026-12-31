import type { WorkflowStatus } from '@dbos-inc/dbos-sdk'
import { INTERRUPTED_FAILURE } from 'db'
import { describe, expect, it, vi } from 'vitest'
import type { ResearcherProjectStore } from '../../../packages/db/src/project-store.js'
import { modelOperationListingSchema } from '../shared/modelOperation.contract'
import type { ModelOperationClient } from './_model_operation.js'
import { createModelOperationHandlers, modelOperationOf } from './model_operations.js'

const ACCOUNT = '51000000-0000-4000-8009-000000000001'
const OTHER_ACCOUNT = '51000000-0000-4000-8009-000000000002'
const PROJECT = '51000000-0000-4000-8000-000000000001'
const SCHEMA = '51000000-0000-4000-8003-000000000001'
const DOCUMENT = '51000000-0000-4000-8001-000000000001'
const SOURCE_REVISION = '51000000-0000-4000-8002-000000000001'
const R1 = '51000000-0000-4000-8004-000000000001'
const R2 = '51000000-0000-4000-8004-000000000002'
const PROPOSED = { status: 'proposed', fields: {}, additions: [], issues: [] }
const TEMPLATE = { _description: 'One entry.', title: 'string' }
const uuid = (n: number) => `51000000-0000-4000-8009-0000000000${n.toString(16).padStart(2, '0')}`

type Overrides = Partial<{
  input: Record<string, unknown> | null
  output: unknown
  createdAt: number
  authenticatedUser: string
  attributes: Record<string, unknown>
}>

/** One recorded workflow as DBOS lists it: a generation on no schema, or a proposal on R1 of SCHEMA. */
function row(kind: 'suggestion' | 'edit', n: number, status: string, overrides: Overrides = {}): WorkflowStatus {
  const operationId = uuid(n)
  const input = kind === 'suggestion'
    ? { operationId, owner: ACCOUNT, projectContextId: PROJECT, sourceRepresentationRevisionId: SOURCE_REVISION,
        extractionSchemaId: null, baseSchemaRevisionId: null, instruction: `Instruction ${n}`, temperature: null }
    : { operationId, owner: ACCOUNT, projectContextId: PROJECT, extractionSchemaId: SCHEMA, baseSchemaRevisionId: R1,
        sourceRepresentationRevisionId: null, instruction: `Instruction ${n}`, temperature: null }
  return {
    workflowID: `${kind}:${operationId}`,
    status,
    workflowName: kind === 'suggestion' ? 'suggestSchema' : 'proposeSchemaEdit',
    workflowClassName: '',
    authenticatedUser: overrides.authenticatedUser ?? ACCOUNT,
    ...(overrides.input === null ? {} : { input: [{ ...input, ...overrides.input }] }),
    output: overrides.output,
    createdAt: overrides.createdAt ?? 1_700_000_000_000 + n,
    priority: 0,
    attributes: overrides.attributes ?? { projectContextId: PROJECT, extractionSchemaId: kind === 'suggestion' ? null : SCHEMA },
  }
}

function fakeClient(rows: WorkflowStatus[]) {
  const client = {
    enqueue: vi.fn(async () => ({}) as never),
    getWorkflow: vi.fn(async (id: string) => rows.find((candidate) => candidate.workflowID === id)),
    listWorkflows: vi.fn(async (query: Parameters<ModelOperationClient['listWorkflows']>[0] = {}) =>
      rows.filter(item => !query.workflowIDs || query.workflowIDs.includes(item.workflowID)).slice(0, query.limit)
        .map(row => query.loadInput === false ? { ...row, input: undefined, output: undefined } : row)),
    cancelWorkflow: vi.fn<(workflowId: string) => Promise<void>>(async () => {}),
    deleteWorkflows: vi.fn<(workflowIds: string[]) => Promise<void>>(async () => {}),
  }
  return client as unknown as ModelOperationClient & typeof client
}

type Store = Pick<ResearcherProjectStore, 'researcherAccountId' | 'modelOperationScopeExists' | 'findSourceDocumentIdsByRevision' | 'getTemplateRecoveryScope'>
function store(exists: () => Promise<boolean> = async () => true): Store {
  return {
    researcherAccountId: ACCOUNT, modelOperationScopeExists: vi.fn(exists),
    getTemplateRecoveryScope: vi.fn(async () => ({ templateRecoveryId: null })),
    findSourceDocumentIdsByRevision: vi.fn(async (_project: string, ids: readonly string[]) =>
      new Map(ids.includes(SOURCE_REVISION) ? [[SOURCE_REVISION, DOCUMENT]] : [])),
  }
}

function handlers(rows: WorkflowStatus[], owned: Store = store()) {
  const client = fakeClient(rows)
  return { client, ...createModelOperationHandlers(owned, () => client) }
}
const get = (query: string) => new Request(`http://local.test/api/model-operations${query}`)
const del = (tail: string) => new Request(`http://local.test/api/model-operations/${tail}`, { method: 'DELETE' })
const LISTING = {
  workflow_id_prefix: ['suggestion:', 'edit:'], authenticatedUser: ACCOUNT, loadInput: false, loadOutput: false,
}

const EXCERPTED = { complete: false as const, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] }

describe('GET /api/model-operations', () => {
  it("lists the owner's generations and edits for a scope, newest first, restricting both reads to the same account and scope", async () => {
    const rows = [row('edit', 2, 'PENDING'), row('suggestion', 1, 'SUCCESS', { output: { ok: true, template: TEMPLATE, raw: '{}', pages: null, baseSchemaRevisionId: null } })]
    const { GET, client } = handlers(rows)

    const response = await GET(get(`?projectContextId=${PROJECT}`))

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = modelOperationListingSchema.parse(await response.json())
    expect(body.operations.map((operation) => operation.workflowId)).toEqual([`edit:${uuid(2)}`, `suggestion:${uuid(1)}`])
    expect(client.listWorkflows).toHaveBeenCalledTimes(2)
    expect(client.listWorkflows).toHaveBeenNthCalledWith(1, { ...LISTING, attributes: { projectContextId: PROJECT, extractionSchemaId: null } })
    expect(client.listWorkflows).toHaveBeenNthCalledWith(2, {
      ...LISTING, attributes: { projectContextId: PROJECT, extractionSchemaId: null },
      applicationName: 'studio', workflowIDs: rows.map(item => item.workflowID), loadInput: true, loadOutput: true,
    })

    const scoped = handlers(rows)
    expect((await scoped.GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))).status).toBe(200)
    expect(scoped.client.listWorkflows).toHaveBeenCalledTimes(2)
    for (const [query] of scoped.client.listWorkflows.mock.calls) {
      expect(query).toMatchObject({ authenticatedUser: ACCOUNT, attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA } })
    }
    expect(scoped.client.getWorkflow).not.toHaveBeenCalled()
  })

  it('maps live, finished and stopped workflows', async () => {
    const rows = [
      row('suggestion', 1, 'ENQUEUED'),
      row('edit', 2, 'PENDING'),
      row('suggestion', 3, 'SUCCESS', { output: { ok: true, template: TEMPLATE, raw: '{}', pages: 2, sourceCoverage: EXCERPTED, baseSchemaRevisionId: R1 }, input: { baseSchemaRevisionId: R1, extractionSchemaId: SCHEMA } }),
      row('edit', 4, 'SUCCESS', { output: { ok: true, baseSchemaRevisionId: R1, response: PROPOSED } }),
      row('suggestion', 5, 'SUCCESS', { output: { ok: false, status: 502, code: 'model_operation_failed', message: 'The model call failed.' } }),
      row('edit', 6, 'CANCELLED'),
      row('suggestion', 7, 'ERROR'),
      row('edit', 8, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'),
      // A row without its input, or one that is not a model operation, is not listed.
      row('edit', 9, 'SUCCESS', { input: null }),
      { ...row('suggestion', 10, 'SUCCESS'), workflowID: `batch:${uuid(10)}` },
    ]
    const { GET } = handlers(rows)

    const body = modelOperationListingSchema.parse(await (await GET(get(`?projectContextId=${PROJECT}`))).json())

    const common = (n: number, kind: 'suggestion' | 'edit') => ({
      workflowId: `${kind}:${uuid(n)}`, operationId: uuid(n), instruction: `Instruction ${n}`, createdAt: new Date(1_700_000_000_000 + n).toISOString(),
    })
    // Newest first: the rows were admitted in order 1..8.
    expect(body.operations.slice().reverse()).toEqual([
      { kind: 'generation', ...common(1, 'suggestion'), status: 'QUEUED', failure: null, baseSchemaRevisionId: null, template: null, sourceCoverage: null },
      { kind: 'proposal', ...common(2, 'edit'), status: 'RUNNING', failure: null, baseSchemaRevisionId: R1, response: null },
      { kind: 'generation', ...common(3, 'suggestion'), status: 'SUCCEEDED', failure: null, baseSchemaRevisionId: R1, template: TEMPLATE, sourceCoverage: EXCERPTED },
      { kind: 'proposal', ...common(4, 'edit'), status: 'SUCCEEDED', failure: null, baseSchemaRevisionId: R1, response: PROPOSED },
      { kind: 'generation', ...common(5, 'suggestion'), status: 'FAILED', failure: { code: 'model_operation_failed', message: 'The model call failed.' }, baseSchemaRevisionId: null, template: null, sourceCoverage: null },
      { kind: 'proposal', ...common(6, 'edit'), status: 'FAILED', failure: { ...INTERRUPTED_FAILURE }, baseSchemaRevisionId: R1, response: null },
      { kind: 'generation', ...common(7, 'suggestion'), status: 'FAILED', failure: { ...INTERRUPTED_FAILURE }, baseSchemaRevisionId: null, template: null, sourceCoverage: null },
      { kind: 'proposal', ...common(8, 'edit'), status: 'FAILED', failure: { ...INTERRUPTED_FAILURE }, baseSchemaRevisionId: R1, response: null },
    ])
    // A generation recorded before the source declaration existed lists as not recorded.
    expect(modelOperationOf(row('suggestion', 11, 'SUCCESS', { output: { ok: true, template: TEMPLATE, raw: '{}', pages: 2, baseSchemaRevisionId: null } })))
      .toMatchObject({ status: 'SUCCEEDED', template: TEMPLATE, sourceCoverage: null })
    expect(modelOperationOf(rows[8]!)).toBeNull()
    expect(modelOperationOf(rows[9]!)).toBeNull()
  })

  it('orders legacy operations from the same millisecond newest-first by workflow ID', async () => {
    const at = 1_700_000_000_500
    const rows = [row('edit', 1, 'PENDING', { createdAt: at }), row('edit', 2, 'PENDING', { createdAt: at }), row('suggestion', 3, 'PENDING', { createdAt: at - 1 })]
    const { GET } = handlers(rows)

    const body = modelOperationListingSchema.parse(await (await GET(get(`?projectContextId=${PROJECT}`))).json())

    expect(body.operations.map((operation) => operation.workflowId)).toEqual([`edit:${uuid(2)}`, `edit:${uuid(1)}`, `suggestion:${uuid(3)}`])
  })

  it('ranks the whole scope before fetching just the newest 20 payloads, even if the clock runs backwards', async () => {
    const rows = Array.from({ length: 22 }, (_, n) => row(n % 2 ? 'edit' : 'suggestion', n, 'PENDING', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, admissionOrder: 22 - n },
    })).reverse()
    rows.unshift(row('edit', 23, 'PENDING'))
    const { GET, client } = handlers(rows)
    const body = modelOperationListingSchema.parse(await (await GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))).json())
    const expected = rows.slice().reverse().slice(0, 20).map(item => item.workflowID)
    expect(body.operations.map(item => item.workflowId)).toEqual(expected)
    const payloadReads = client.listWorkflows.mock.calls.filter(([query]) => query?.loadInput || query?.loadOutput)
    expect(payloadReads).toHaveLength(1)
    expect(payloadReads[0]![0]?.workflowIDs).toEqual(expected)
  })

  it('finds the newest surviving operations past removed PDFs, preserving edits with no PDF and historical readings', async () => {
    const deleted = uuid(99)
    const preserved = row('edit', 2, 'SUCCESS', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: SOURCE_REVISION },
      input: { sourceRepresentationRevisionId: SOURCE_REVISION }, output: { ok: true, response: PROPOSED },
    })
    const removed = Array.from({ length: 22 }, (_, i) => row('edit', i + 3, 'SUCCESS', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, sourceDocumentId: uuid(98), sourceRepresentationRevisionId: deleted },
      input: { sourceRepresentationRevisionId: deleted }, output: { ok: true, response: PROPOSED },
    }))
    const noPdf = row('edit', 1, 'PENDING')
    const legacy = row('edit', 25, 'PENDING', { input: { sourceRepresentationRevisionId: deleted } })
    const mismatch = row('edit', 26, 'PENDING', {
      attributes: { ...preserved.attributes, sourceDocumentId: uuid(98) }, input: { sourceRepresentationRevisionId: SOURCE_REVISION },
    })
    const { GET, client } = handlers([noPdf, preserved, ...removed, legacy, mismatch])
    const response = await GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))
    expect(response.status).toBe(200)
    const body = modelOperationListingSchema.parse(await response.json())
    expect(body.operations.map(o => o.workflowId)).toEqual([preserved.workflowID, noPdf.workflowID])
    const payloads = client.listWorkflows.mock.calls.flatMap(([query]) => query?.workflowIDs ?? [])
    expect(payloads).not.toContain(removed[0]!.workflowID)
    expect(payloads).toHaveLength(3)
  })

  it('rechecks the first page when a PDF disappears while the next page is being loaded', async () => {
    const source = row('edit', 21, 'PENDING', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: SOURCE_REVISION },
      input: { sourceRepresentationRevisionId: SOURCE_REVISION },
    })
    const removed = Array.from({ length: 19 }, (_, i) => row('edit', i + 2, 'PENDING', {
      input: { sourceRepresentationRevisionId: uuid(99) },
    }))
    const kept = row('edit', 1, 'PENDING')
    const owned = store()
    const { GET, client } = handlers([source, ...removed, kept], owned)
    vi.mocked(owned.findSourceDocumentIdsByRevision).mockImplementation(async () =>
      new Map(client.listWorkflows.mock.calls.some(([query]) => query?.workflowIDs?.includes(kept.workflowID))
        ? [] : [[SOURCE_REVISION, DOCUMENT]]))
    const response = await GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))
    const body = modelOperationListingSchema.parse(await response.json())
    expect(body.operations.map(o => o.workflowId)).toEqual([kept.workflowID])
  })

  it('returns 404 if the project disappears between the owner and conversation reads', async () => {
    const owned = store()
    vi.mocked(owned.getTemplateRecoveryScope).mockResolvedValue(null)
    const { GET } = handlers([row('edit', 1, 'PENDING')], owned)
    expect((await GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))).status).toBe(404)
  })

  it('checks the source and the same admission again after fetching payloads', async () => {
    const source = row('suggestion', 1, 'PENDING', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: null, sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: SOURCE_REVISION },
    })
    const old = row('edit', 2, 'PENDING')
    const owned = store()
    vi.mocked(owned.findSourceDocumentIdsByRevision).mockResolvedValueOnce(new Map([[SOURCE_REVISION, DOCUMENT]])).mockResolvedValue(new Map())
    const { GET, client } = handlers([source, old], owned)
    client.listWorkflows.mockResolvedValueOnce([old, source]).mockResolvedValueOnce([source, { ...old, createdAt: old.createdAt + 1 }])
    const response = await GET(get(`?projectContextId=${PROJECT}`))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ operations: [] })
  })

  it('does not disclose results or permit changes when the source lookup fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const owned = store()
      vi.mocked(owned.findSourceDocumentIdsByRevision).mockRejectedValue(new Error('offline'))
      const target = row('suggestion', 1, 'PENDING')
      const { GET, DELETE, client } = handlers([target], owned)
      expect((await GET(get(`?projectContextId=${PROJECT}`))).status).toBe(503)
      expect((await DELETE(del(target.workflowID))).status).toBe(503)
      expect(client.cancelWorkflow).not.toHaveBeenCalled()
    } finally { errors.mockRestore() }
  })

  it('only reopens work after the latest clear and drops a listing overtaken by a second clear', async () => {
    const old = row('edit', 2, 'PENDING')
    const visible = row('edit', 1, 'PENDING', { attributes: { ...old.attributes, templateRecoveryId: R1 } })
    const owned = store()
    const active = vi.mocked(owned.getTemplateRecoveryScope).mockResolvedValue({ templateRecoveryId: R1 })
    const { GET, DELETE, client } = handlers([old, visible], owned)
    const query = get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`)
    const body = modelOperationListingSchema.parse(await (await GET(query)).json())
    expect(body.operations.map(o => o.workflowId)).toEqual([visible.workflowID])
    expect((await DELETE(del(old.workflowID))).status).toBe(404)
    expect(client.cancelWorkflow).not.toHaveBeenCalled()
    active.mockResolvedValueOnce({ templateRecoveryId: R1 }).mockResolvedValue({ templateRecoveryId: R2 })
    expect(await (await GET(query)).json()).toEqual({ operations: [] })
  })

  it('an empty scope does not send an empty ID filter to DBOS', async () => {
    const { GET, client } = handlers([])
    expect(await (await GET(get(`?projectContextId=${PROJECT}`))).json()).toEqual({ operations: [] })
    expect(client.listWorkflows).toHaveBeenCalledTimes(1)
  })

  it('does not deliver the payload of a template deleted after the metadata query', async () => {
    const owned = store()
    vi.mocked(owned.modelOperationScopeExists).mockResolvedValueOnce(true).mockResolvedValue(false)
    const { GET, client } = handlers([row('edit', 1, 'SUCCESS', { output: { ok: true, response: PROPOSED } })], owned)
    const response = await GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))
    expect(client.listWorkflows).toHaveBeenCalledTimes(2)
    expect(response.status).toBe(404)
    expect(await response.json()).not.toHaveProperty('operations')
  })

  it('an unowned or deleted scope is 404 and lists nothing', async () => {
    const owned = store(async () => false)
    const { GET, client } = handlers([row('edit', 1, 'PENDING')], owned)

    const response = await GET(get(`?projectContextId=${PROJECT}&extractionSchemaId=${SCHEMA}`))

    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: { code: 'not_found', message: 'Model operation was not found.' } })
    expect(owned.modelOperationScopeExists).toHaveBeenCalledExactlyOnceWith(PROJECT, SCHEMA)
    expect(client.listWorkflows).not.toHaveBeenCalled()
  })

  it('a malformed scope is 422', async () => {
    const owned = store()
    const { GET, client } = handlers([], owned)
    for (const query of ['', '?projectContextId=nope', '?projectContextId=51000000-0000-4000-8000-00000000000A', `?projectContextId=${PROJECT}&extractionSchemaId=x`]) {
      const response = await GET(get(query))
      expect(response.status, query).toBe(422)
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } })
    }
    expect(owned.modelOperationScopeExists).not.toHaveBeenCalled()
    expect(client.listWorkflows).not.toHaveBeenCalled()
    expect((await GET(new Request(`http://local.test/api/model-operations/edit:${uuid(1)}`))).status).toBe(404)
  })

  it('a DBOS outage is 503', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { GET, client } = handlers([])
    client.listWorkflows.mockRejectedValueOnce(new Error('connection refused'))
    const response = await GET(get(`?projectContextId=${PROJECT}`))
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: { code: 'persistence_unavailable', message: 'Model operations are unavailable.' } })

    const storeDown = handlers([], store(async () => { throw new Error('connection refused') }))
    expect((await storeDown.GET(get(`?projectContextId=${PROJECT}`))).status).toBe(503)
    expect(storeDown.client.listWorkflows).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })
})

describe('DELETE /api/model-operations/<workflow ID>', () => {
  it('does not stop or discard work of a deleted PDF or retire a surviving proposal through its ID', async () => {
    const deleted = uuid(99)
    const inaccessible = { input: { sourceRepresentationRevisionId: deleted } }
    const proposed = { ok: true, response: PROPOSED }
    const kept = row('edit', 1, 'SUCCESS', { output: proposed })
    const gone = row('edit', 2, 'SUCCESS', { ...inaccessible, output: proposed })
    const current = row('edit', 3, 'SUCCESS', { output: proposed })
    const pending = row('suggestion', 4, 'PENDING', inaccessible)
    const { DELETE, client } = handlers([kept, gone, current, pending])
    expect((await DELETE(del(gone.workflowID))).status).toBe(404)
    expect((await DELETE(del(pending.workflowID + '?stopOnly=1'))).status).toBe(404)
    expect(client.deleteWorkflows).not.toHaveBeenCalled()
    expect(client.cancelWorkflow).not.toHaveBeenCalled()
    expect((await DELETE(del(current.workflowID))).status).toBe(204)
    expect([...client.deleteWorkflows.mock.calls[0]![0]].sort()).toEqual([kept.workflowID, current.workflowID])
  })

  it('refuses to stop a pinned correction after its source or its conversation disappears', async () => {
    const attributes = { projectContextId: PROJECT, extractionId: uuid(2), sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: SOURCE_REVISION }
    const running = { ...row('edit', 1, 'PENDING'), workflowID: 'correct:' + uuid(1), attributes, input: [{ extractionId: uuid(2) }] }
    const owned = store()
    const { DELETE, client } = handlers([running], owned)
    vi.mocked(owned.findSourceDocumentIdsByRevision).mockResolvedValueOnce(new Map())
    expect((await DELETE(del(running.workflowID))).status).toBe(404)
    vi.mocked(owned.getTemplateRecoveryScope).mockResolvedValueOnce({ templateRecoveryId: R1 })
    expect((await DELETE(del(running.workflowID))).status).toBe(404)
    expect(client.cancelWorkflow).not.toHaveBeenCalled()
  })

  it('still cancels a correction bound to an extraction rather than to a PDF revision', async () => {
    const running = { ...row('edit', 1, 'PENDING'), workflowID: 'correct:' + uuid(1),
      attributes: { projectContextId: PROJECT, extractionId: uuid(2) }, input: [{ extractionId: uuid(2) }] }
    const { DELETE, client } = handlers([running])
    expect((await DELETE(del(running.workflowID))).status).toBe(204)
    expect(client.cancelWorkflow).toHaveBeenCalledExactlyOnceWith(running.workflowID)
  })

  it('does not stop a replacement, a completed request or an operation of a deleted template', async () => {
    const original = row('edit', 2, 'PENDING', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, admissionOrder: 1 },
    })
    for (const later of [
      undefined,
      { ...original, status: 'SUCCESS' },
      { ...original, attributes: { ...original.attributes, admissionOrder: 2 } },
      { ...original, authenticatedUser: OTHER_ACCOUNT },
      { ...original, createdAt: original.createdAt + 1 },
      original,
    ]) {
      const owned = store()
      if (later === original) vi.mocked(owned.modelOperationScopeExists).mockResolvedValueOnce(true).mockResolvedValue(false)
      const { DELETE, client } = handlers([original], owned)
      client.getWorkflow.mockResolvedValueOnce(original).mockResolvedValueOnce(later)
      expect((await DELETE(del(original.workflowID + '?stopOnly=1'))).status).toBe(204)
      expect(client.cancelWorkflow).not.toHaveBeenCalled()
      expect(client.deleteWorkflows).not.toHaveBeenCalled()
    }
  })

  it('cancels a live operation', async () => {
    for (const status of ['ENQUEUED', 'PENDING']) {
      const { DELETE, client } = handlers([row('edit', 1, status)])
      const response = await DELETE(del(encodeURIComponent(`edit:${uuid(1)}`)))
      expect(response.status, status).toBe(204)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(client.cancelWorkflow).toHaveBeenCalledExactlyOnceWith(`edit:${uuid(1)}`)
      expect(client.deleteWorkflows).not.toHaveBeenCalled()
    }
  })

  it('stops a running chat question in the account\'s project, and leaves a finished one as it is', async () => {
    const chat = (status: string, overrides: Overrides = {}) => ({ ...row('suggestion', 1, status, overrides), workflowID: `chat:${uuid(1)}`,
      workflowName: 'answerSchemaChat', attributes: overrides.attributes ?? { projectContextId: PROJECT, sourceRepresentationRevisionId: SOURCE_REVISION } })
    const running = handlers([chat('PENDING')])
    expect((await running.DELETE(del(encodeURIComponent(`chat:${uuid(1)}`)))).status).toBe(204)
    expect(running.client.cancelWorkflow).toHaveBeenCalledExactlyOnceWith(`chat:${uuid(1)}`)

    const finished = handlers([chat('SUCCESS', { output: { ok: true } })])
    expect((await finished.DELETE(del(encodeURIComponent(`chat:${uuid(1)}`)))).status).toBe(204)
    expect(finished.client.cancelWorkflow).not.toHaveBeenCalled()
    expect(finished.client.deleteWorkflows).not.toHaveBeenCalled()

    const foreign = handlers([chat('PENDING', { authenticatedUser: OTHER_ACCOUNT })])
    expect((await foreign.DELETE(del(encodeURIComponent(`chat:${uuid(1)}`)))).status).toBe(404)
    expect(foreign.client.cancelWorkflow).not.toHaveBeenCalled()
  })

  it("deletes a finished proposal and every older finished proposal on its base, never a newer one or another base's", async () => {
    const proposal = (n: number, base: string) => row('edit', n, 'SUCCESS', { output: { ok: true, baseSchemaRevisionId: base, response: PROPOSED }, input: { baseSchemaRevisionId: base } })
    const rows = [proposal(1, R1), proposal(2, R1), proposal(3, R1), proposal(4, R2)]
    const owned = store()
    const { DELETE, client } = handlers(rows, owned)

    const response = await DELETE(del(encodeURIComponent(`edit:${uuid(2)}`)))

    expect(response.status).toBe(204)
    expect(vi.mocked(owned.modelOperationScopeExists).mock.calls).toEqual([[PROJECT, SCHEMA], [PROJECT, SCHEMA]])
    const filter = {
      workflow_id_prefix: 'edit:', attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA },
      authenticatedUser: ACCOUNT, status: 'SUCCESS',
    }
    expect(client.listWorkflows).toHaveBeenNthCalledWith(1, { ...filter, loadInput: false, loadOutput: false })
    expect(client.listWorkflows).toHaveBeenNthCalledWith(2, {
      ...filter, applicationName: 'studio', workflowIDs: [`edit:${uuid(1)}`], loadInput: true, loadOutput: true,
    })
    expect(client.deleteWorkflows).toHaveBeenCalledOnce()
    expect([...client.deleteWorkflows.mock.calls[0]![0]].sort()).toEqual([`edit:${uuid(1)}`, `edit:${uuid(2)}`])
    expect(client.cancelWorkflow).not.toHaveBeenCalled()
  })

  it('uses the same ID tie-break for legacy proposals without admission metadata as the listing', async () => {
    const at = 1_700_000_000_500
    const proposal = (n: number) => row('edit', n, 'SUCCESS', { output: { ok: true, baseSchemaRevisionId: R1, response: PROPOSED }, createdAt: at })
    const newestFirst = handlers([proposal(1), proposal(2)])
    expect((await newestFirst.DELETE(del(encodeURIComponent(`edit:${uuid(2)}`)))).status).toBe(204)
    expect([...newestFirst.client.deleteWorkflows.mock.calls[0]![0]].sort()).toEqual([`edit:${uuid(1)}`, `edit:${uuid(2)}`])

    const oldestFirst = handlers([proposal(1), proposal(2)])
    expect((await oldestFirst.DELETE(del(encodeURIComponent(`edit:${uuid(1)}`)))).status).toBe(204)
    expect(oldestFirst.client.deleteWorkflows).toHaveBeenCalledExactlyOnceWith([`edit:${uuid(1)}`])
  })

  it('discards older proposals across clock changes, preserving replies, failures, and later work', async () => {
    const proposed = { ok: true, baseSchemaRevisionId: R1, response: PROPOSED }
    const edit = (n: number, order: number, output: unknown = proposed) => row('edit', n, 'SUCCESS', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, admissionOrder: order }, output,
    })
    const { DELETE, client } = handlers([
      edit(1, 5), edit(2, 4), edit(3, 3), edit(4, 2, { ok: true, response: { status: 'answered', answer: 'Yes' } }),
      edit(5, 1, { ok: false }), row('edit', 6, 'SUCCESS', { output: proposed }),
    ])
    expect((await DELETE(del(`edit:${uuid(2)}?stopOnly=1`))).status).toBe(204)
    expect(client.deleteWorkflows).not.toHaveBeenCalled()
    expect((await DELETE(del(`edit:${uuid(2)}`))).status).toBe(204)
    expect(client.deleteWorkflows).toHaveBeenCalledTimes(1)
    expect(client.deleteWorkflows.mock.calls[0]![0].slice().sort()).toEqual([2, 3, 6].map(n => `edit:${uuid(n)}`))
  })

  it('does not delete a replacement when another Discard retired this ID during authorization', async () => {
    const proposal = (admissionOrder: number) => row('edit', 2, 'SUCCESS', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, admissionOrder },
      output: { ok: true, baseSchemaRevisionId: R1, response: PROPOSED },
    })
    for (const later of [[], [proposal(3)]]) {
      const { DELETE, client } = handlers([proposal(2)])
      client.listWorkflows.mockResolvedValueOnce(later)
      expect((await DELETE(del(`edit:${uuid(2)}`))).status).toBe(204)
      expect(client.deleteWorkflows).not.toHaveBeenCalled()
    }
  })

  it('rechecks the original generation before removing its rewrites', async () => {
    const original = row('suggestion', 1, 'SUCCESS', {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA, admissionOrder: 1 },
      input: { extractionSchemaId: SCHEMA, baseSchemaRevisionId: R1 },
      output: { ok: true, baseSchemaRevisionId: R1, template: TEMPLATE },
    })
    const { DELETE, client } = handlers([original])
    client.getWorkflow.mockResolvedValueOnce(original).mockResolvedValueOnce({
      ...original, status: 'PENDING', attributes: { ...original.attributes, admissionOrder: 2 },
    })
    expect((await DELETE(del(`suggestion:${uuid(1)}?discardNoteRewritesFor=${R1}`))).status).toBe(204)
    expect(client.deleteWorkflows).not.toHaveBeenCalled()
  })

  it('only retires the explicitly rejected generation on its named base', async () => {
    const candidate = (n: number, status: string) => row('suggestion', n, status, {
      attributes: { projectContextId: PROJECT, extractionSchemaId: SCHEMA },
      input: { extractionSchemaId: SCHEMA, baseSchemaRevisionId: R1 },
      output: { ok: true, baseSchemaRevisionId: R1, template: TEMPLATE, fieldDescriptions: [{ path: ['title'], description: 'Rewrite' }] },
    })
    const { DELETE, client } = handlers([
      candidate(1, 'SUCCESS'), candidate(2, 'SUCCESS'), candidate(3, 'PENDING'),
      row('edit', 4, 'SUCCESS', { output: { ok: true, response: PROPOSED } }),
    ])
    const target = encodeURIComponent(`suggestion:${uuid(1)}`)
    expect((await DELETE(del(target))).status).toBe(204)
    expect((await DELETE(del(`${target}?discardNoteRewritesFor=${R1}&stopOnly=1`))).status).toBe(422)
    expect((await DELETE(del(`${target}?discardNoteRewritesFor=${R2}`))).status).toBe(422)
    expect((await DELETE(del(`suggestion:${uuid(3)}?discardNoteRewritesFor=${R1}`))).status).toBe(422)
    expect((await DELETE(del(`edit:${uuid(4)}?discardNoteRewritesFor=${R1}`))).status).toBe(422)
    expect(client.deleteWorkflows).not.toHaveBeenCalled()
    expect(client.cancelWorkflow).not.toHaveBeenCalled()
    expect((await DELETE(del(`${target}?discardNoteRewritesFor=${R1}`))).status).toBe(204)
    expect(client.deleteWorkflows).toHaveBeenCalledExactlyOnceWith([`suggestion:${uuid(1)}`])
    expect(client.listWorkflows).not.toHaveBeenCalled()
  })

  it('deletes nothing for any other settled operation', async () => {
    const settled = [
      row('suggestion', 1, 'SUCCESS', { output: { ok: true, template: TEMPLATE, raw: '{}', pages: null, baseSchemaRevisionId: null } }),
      row('edit', 2, 'SUCCESS', { output: { ok: false, status: 502, code: 'model_operation_failed', message: 'Failed.' } }),
      row('edit', 3, 'CANCELLED'),
      row('edit', 4, 'SUCCESS', { output: { ok: true, response: { status: 'answered', answer: 'Answer' } } }),
      row('edit', 5, 'SUCCESS', { output: { ok: true, response: { status: 'requested', action: 'generate' } } }),
    ]
    for (const recorded of settled) {
      const { DELETE, client } = handlers([recorded])
      expect((await DELETE(del(encodeURIComponent(recorded.workflowID)))).status, recorded.workflowID).toBe(204)
      expect(client.cancelWorkflow).not.toHaveBeenCalled()
      expect(client.deleteWorkflows).not.toHaveBeenCalled()
      expect(client.listWorkflows).not.toHaveBeenCalled()
    }
  })

  it('a workflow of another account, of a deleted scope, or a malformed or percent-broken ID is 404 and changes nothing', async () => {
    const foreign = handlers([row('edit', 1, 'PENDING', { authenticatedUser: OTHER_ACCOUNT })])
    const gone = handlers([row('edit', 1, 'PENDING')], store(async () => false))
    const unknown = handlers([])
    const malformed = handlers([row('edit', 1, 'PENDING')])
    const cases: [string, ReturnType<typeof handlers>, string][] = [
      ['another account', foreign, encodeURIComponent(`edit:${uuid(1)}`)],
      ['a deleted scope', gone, encodeURIComponent(`edit:${uuid(1)}`)],
      ['an unknown workflow', unknown, encodeURIComponent(`suggestion:${uuid(1)}`)],
      ['another kind of workflow', malformed, encodeURIComponent(`suggest:${uuid(1)}:1`)],
      ['a bare UUID', malformed, uuid(1)],
      ['a broken escape', malformed, '%E0%A4%A'],
      ['no ID', malformed, ''],
    ]
    for (const [what, { DELETE, client }, tail] of cases) {
      const response = await DELETE(del(tail))
      expect(response.status, what).toBe(404)
      await expect(response.json()).resolves.toEqual({ error: { code: 'not_found', message: 'Model operation was not found.' } })
      expect(client.cancelWorkflow, what).not.toHaveBeenCalled()
      expect(client.deleteWorkflows, what).not.toHaveBeenCalled()
    }
    expect(malformed.client.getWorkflow).not.toHaveBeenCalled()
    expect(gone.client.getWorkflow).toHaveBeenCalledOnce()
  })

  it('a DBOS outage is 503', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { DELETE, client } = handlers([row('edit', 1, 'PENDING')])
    client.cancelWorkflow.mockRejectedValueOnce(new Error('connection refused'))
    const response = await DELETE(del(encodeURIComponent(`edit:${uuid(1)}`)))
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    vi.restoreAllMocks()
  })
})
