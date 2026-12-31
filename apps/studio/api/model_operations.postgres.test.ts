import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createInternalProjectWorkerStore, db, INTERRUPTED_FAILURE, pool } from 'db'
import { dbosSteps } from 'extraction'
import { createCanonicalPackageStore } from '../../../packages/db/src/artifact-store.js'
import { launchStudioDbos, shutdownStudioDbos, studioDbos } from '../server/dbos.js'
import { modelOperationListingSchema, type ModelOperation } from '../shared/modelOperation.contract.js'
import {
  configureOwnerRoute,
  removeInteractiveScope,
  seedInteractiveScope,
  seedSchemaRevision,
  type InteractiveScope,
} from '../test/support/interactive.js'
import { disposableDatabaseUrl, dropSchemas, testSchemas } from '../test/support/postgres.js'
import { startScriptedModelServer, type ScriptedModelServer } from '../test/support/scriptedModelServer.js'
import { seedSuggestionSources, suggestionResearcherStore } from '../test/support/suggestionWorkflow.js'
import { deploymentModels } from './_deployment_models.js'
import { generateSchemaWithModel } from './_schema_suggestion.js'
import { createModelKeyCache } from './_model_keys.js'
import { proposeSchemaEdit } from './_schema_edit.js'
import { registerSchemaEditWorkflow, type SchemaEditPorts } from './_schema_edit_workflow.js'
import { registerSchemaGenerationWorkflow, type SchemaGenerationPorts } from './_schema_generation_workflow.js'
import { answerFromWindow, answerSchemaChat, combineWindowAnswers } from './_schema_chat.js'
import { registerSchemaChatWorkflow } from './_schema_chat_workflow.js'
import { createPostSchemaChat } from './schema_chat.js'
import { createPostEditSchema } from './edit_schema.js'
import { createPostGenerateSchema } from './generate_schema.js'
import { createModelOperationHandlers } from './model_operations.js'
import { createResearcherApiHandlers as createChatHandlers } from './project_chat.js'

const url = disposableDatabaseUrl()
const scratch = mkdtempSync(join(tmpdir(), 'free-model-operations-'))
const packages = createCanonicalPackageStore(join(scratch, 'packages'))
const schemas = testSchemas()
const scopes: InteractiveScope[] = []
const TEMPLATE = '{"_description":"One catalogue entry.","title":"string"}'
// The seeded base schema, unchanged: an edit that proposes nothing.
const ENVELOPE = '{"_description":"One catalogue entry."}'
const PROPOSED = { status: 'proposed', fields: {}, additions: [], issues: [] }

let server: ScriptedModelServer
const keys = createModelKeyCache()
const worker = createInternalProjectWorkerStore(db, { packages })
const generationPorts: SchemaGenerationPorts = {
  steps: dbosSteps,
  readSource: (id) => worker.readRevisionSchemaSource(id),
  generate: (caller, input) =>
    generateSchemaWithModel(caller, input, undefined, { keys, keyWaitMs: 400, deployment: deploymentModels({}) }),
}
const editPorts: SchemaEditPorts = {
  steps: dbosSteps,
  readSchemaTree: (schemaId, revisionId) => worker.readSchemaRevisionTree(schemaId, revisionId),
  readSource: (id) => worker.readRevisionSchemaSource(id),
  propose: proposeSchemaEdit,
  generate: (caller, input) =>
    generateSchemaWithModel(caller, input, undefined, { keys, keyWaitMs: 400, deployment: deploymentModels({}) }),
}

type Base = { extractionSchemaId: string; schemaRevisionId: string }

/** The handlers on the account's real store and this process's admission client, as server/app.ts wires them. */
function handlersFor(accountId: string) {
  return createModelOperationHandlers(suggestionResearcherStore(accountId), () => studioDbos().admission)
}

function listing(accountId: string, projectContextId: string, extractionSchemaId?: string) {
  const query = new URLSearchParams({ projectContextId, ...(extractionSchemaId ? { extractionSchemaId } : {}) })
  return handlersFor(accountId).GET(new Request(`http://local.test/api/model-operations?${query}`))
}

async function operations(accountId: string, projectContextId: string, extractionSchemaId?: string): Promise<ModelOperation[]> {
  const response = await listing(accountId, projectContextId, extractionSchemaId)
  expect(response.status).toBe(200)
  return modelOperationListingSchema.parse(await response.json()).operations
}

function remove(accountId: string, workflowId: string) {
  return handlersFor(accountId).DELETE(
    new Request(`http://local.test/api/model-operations/${encodeURIComponent(workflowId)}`, { method: 'DELETE' }),
  )
}

function generate(scope: InteractiveScope, operationId: string, instruction = 'Catalog entries') {
  const form = new FormData()
  form.append('project_context_id', scope.projectContextId)
  form.append('source_representation_revision_id', scope.sourceRepresentationRevisionId)
  form.append('operation_id', operationId)
  form.append('instruction', instruction)
  const handler = createPostGenerateSchema(suggestionResearcherStore(scope.accountId), () => studioDbos().admission)
  return handler(new Request('http://local.test/api/generate_schema', { method: 'POST', body: form }))
}

function propose(scope: InteractiveScope, base: Base, operationId: string, grounded = false) {
  const form = new FormData()
  form.append('project_context_id', scope.projectContextId)
  form.append('extraction_schema_id', base.extractionSchemaId)
  form.append('schema_revision_id', base.schemaRevisionId)
  if (grounded) form.append('source_representation_revision_id', scope.sourceRepresentationRevisionId)
  form.append('operation_id', operationId)
  form.append('instruction', `Rename title to heading (${operationId})`)
  const handler = createPostEditSchema(suggestionResearcherStore(scope.accountId), () => studioDbos().admission)
  return handler(new Request('http://local.test/api/edit_schema', { method: 'POST', body: form }))
}

/** A researcher with one document and a keyless scripted route on both model routes. */
async function seed(): Promise<InteractiveScope> {
  const scope = await seedInteractiveScope(packages)
  scopes.push(scope)
  await configureOwnerRoute(scope.accountId, { provider: 'openai-compatible', baseUrl: server.baseUrl, modelId: 'scripted', hasKey: false }, keys)
  return scope
}

async function statusOf(workflowId: string) {
  return (await studioDbos().admission.getWorkflow(workflowId))?.status
}

async function until(predicate: () => Promise<boolean> | boolean, timeoutMs: number, what: string) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** A generation whose scripted call is held: the operation is running until the call is released or cancelled. */
async function runningGeneration(scope: InteractiveScope) {
  const operationId = randomUUID()
  const callsBefore = server.calls().length
  server.reply({ text: TEMPLATE, hold: true })
  const response = generate(scope, operationId)
  await server.waitForCall(callsBefore + 1)
  return { workflowId: `suggestion:${operationId}`, response }
}

async function finishedGeneration(scope: InteractiveScope) {
  const operationId = randomUUID()
  server.reply({ text: TEMPLATE })
  expect((await generate(scope, operationId)).status).toBe(200)
  return `suggestion:${operationId}`
}

beforeAll(async () => {
  server = await startScriptedModelServer()
  await launchStudioDbos({
    databaseUrl: url,
    keiDatabaseUrl: url,
    ...schemas,
    register: () => {
      registerSchemaGenerationWorkflow(() => generationPorts)
      registerSchemaEditWorkflow(() => editPorts)
      registerSchemaChatWorkflow(() => ({
        steps: dbosSteps, readSource: generationPorts.readSource,
        answer: (caller, source, message, call) => answerSchemaChat(caller, source, message, call, {
          keys, keyWaitMs: 400, deployment: deploymentModels({}),
        }),
        answerWindow: answerFromWindow, combineAnswers: combineWindowAnswers,
      }))
    },
  })
})

afterEach(() => {
  server.release()
  keys.clear()
})

afterAll(async () => {
  try {
    await shutdownStudioDbos()
    for (const scope of scopes) await removeInteractiveScope(scope)
  } finally {
    try {
      await dropSchemas(url, schemas.schema, schemas.keiSchema)
    } finally {
      await server.close()
      await db.close()
      await pool.end()
      rmSync(scratch, { recursive: true, force: true })
    }
  }
})

describe('GET and DELETE /api/model-operations on PostgreSQL', () => {
  it('a first generation is listed under the project with no Extraction Schema, and not under a schema', async () => {
    const scope = await seed()
    const workflowId = await finishedGeneration(scope)
    const base = await seedSchemaRevision(scope)

    const listed = await operations(scope.accountId, scope.projectContextId)
    expect(listed).toEqual([{
      kind: 'generation', workflowId, operationId: workflowId.slice('suggestion:'.length), status: 'SUCCEEDED',
      instruction: 'Catalog entries', createdAt: expect.any(String), failure: null, baseSchemaRevisionId: null,
      template: { _description: 'One catalogue entry.', title: 'string' }, fieldDescriptions: [], sourceCoverage: { complete: true },
    }])
    expect(await operations(scope.accountId, scope.projectContextId, base.extractionSchemaId)).toEqual([])
  })

  it('a running operation is listed with its instruction, and DELETE cancels it', async () => {
    const scope = await seed()
    const { workflowId, response } = await runningGeneration(scope)

    const [running] = await operations(scope.accountId, scope.projectContextId)
    expect(running).toMatchObject({ kind: 'generation', workflowId, status: 'RUNNING', instruction: 'Catalog entries', failure: null, template: null })

    const cancelled = await remove(scope.accountId, workflowId)
    expect(cancelled.status).toBe(204)
    expect(cancelled.headers.get('cache-control')).toBe('no-store')
    await until(async () => (await statusOf(workflowId)) === 'CANCELLED', 5_000, 'the workflow to be cancelled')
    expect((await response).status).toBe(409)
    const [stopped] = await operations(scope.accountId, scope.projectContextId)
    expect(stopped).toMatchObject({ workflowId, status: 'FAILED', failure: { ...INTERRUPTED_FAILURE } })
  })

  it('detaches an earlier HTTP request when its discarded ID is admitted again before the next poll', async () => {
    const scope = await seed()
    const base = await seedSchemaRevision(scope)
    const replacement = await seed()
    const other = await seedSchemaRevision(replacement)
    const id = randomUUID()
    const workflowId = `edit:${id}`
    const client = studioDbos().admission
    const list = client.listWorkflows.bind(client)
    const blocked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = vi.spyOn(client, 'listWorkflows').mockImplementation(async query => {
      if (query?.workflowIDs?.includes(workflowId) && query.loadInput === false && query.loadOutput === true) {
        blocked.resolve()
        await release.promise
      }
      return list(query)
    })

    server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
    const pending = propose(scope, base, id)
    try {
      await Promise.race([blocked.promise, pending.then(() => { throw new Error('The first request did not poll.') })])
      pause.mockRestore()
      await until(async () => (await statusOf(workflowId)) === 'SUCCESS', 15_000, 'the first proposal')
      expect((await remove(scope.accountId, workflowId)).status).toBe(204)
      expect(await statusOf(workflowId)).toBeUndefined()
      server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
      expect((await propose(replacement, other, id)).status).toBe(200)
    } finally {
      pause.mockRestore()
      release.resolve()
    }
    const result = await pending
    expect(result.status).toBe(409)
    await expect(result.json()).resolves.toMatchObject({ error: { code: 'operation_conflict' } })
    expect(await statusOf(workflowId)).toBe('SUCCESS')
  })

  it('Discard deletes that proposal and every older finished proposal on its base; a newer one from another tab survives', async () => {
    const scope = await seed()
    const base = await seedSchemaRevision(scope)
    const other: Base = { extractionSchemaId: base.extractionSchemaId, schemaRevisionId: randomUUID() }
    await db.orm.public.SchemaRevision.create({
      id: other.schemaRevisionId, extractionSchemaId: base.extractionSchemaId, revisionNumber: 2, origin: 'RESEARCHER_EDIT',
      schemaTree: { recordDescription: 'One catalogue entry.', schemaNodes: [] },
    })
    const ids: string[] = []
    for (const target of [base, base, base, other]) {
      const operationId = randomUUID()
      server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
      const response = await propose(scope, target, operationId)
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual(PROPOSED)
      ids.push(`edit:${operationId}`)
    }
    const [p1, p2, p3, q] = ids as [string, string, string, string]
    // A clock correction during the third admission must not make it disposable with the second.
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      await client.query(
        `UPDATE "${schemas.schema}".workflow_status SET created_at = (SELECT created_at - 60000 FROM "${schemas.schema}".workflow_status WHERE workflow_uuid = $1) WHERE workflow_uuid = $2`,
        [p1, p3],
      )
    } finally {
      await client.end()
    }
    expect((await operations(scope.accountId, scope.projectContextId, base.extractionSchemaId)).map((operation) => operation.workflowId)).toEqual([q, p3, p2, p1])

    expect((await remove(scope.accountId, p2)).status).toBe(204)

    const surviving = await operations(scope.accountId, scope.projectContextId, base.extractionSchemaId)
    expect(surviving.map((operation) => operation.workflowId)).toEqual([q, p3])
    expect(surviving.map((operation) => operation.baseSchemaRevisionId)).toEqual([other.schemaRevisionId, base.schemaRevisionId])
    expect(await statusOf(p1)).toBeUndefined()
    expect(await statusOf(p2)).toBeUndefined()
    // A second Discard of a gone proposal is 404; discarding the newest deletes only it now.
    expect((await remove(scope.accountId, p2)).status).toBe(404)
    expect((await remove(scope.accountId, p3)).status).toBe(204)
    expect((await operations(scope.accountId, scope.projectContextId, base.extractionSchemaId)).map((operation) => operation.workflowId)).toEqual([q])
  })

  it('two proposals admitted in the same millisecond are discarded in the order the listing shows', async () => {
    const scope = await seed()
    const base = await seedSchemaRevision(scope)
    const ids: string[] = []
    // UUID ordering is deliberately opposite to the order in which the requests arrive.
    for (const operationId of [randomUUID(), randomUUID()].sort().reverse()) {
      server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
      expect((await propose(scope, base, operationId)).status).toBe(200)
      ids.push(`edit:${operationId}`)
    }
    // DBOS stamps created_at in milliseconds and orders by it alone: make the two share one stamp.
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      await client.query(
        `UPDATE "${schemas.schema}".workflow_status SET created_at = (SELECT created_at FROM "${schemas.schema}".workflow_status WHERE workflow_uuid = $1) WHERE workflow_uuid = $2`,
        [ids[0], ids[1]],
      )
    } finally {
      await client.end()
    }
    const [older, newer] = ids as [string, string]

    const listed = (await operations(scope.accountId, scope.projectContextId, base.extractionSchemaId)).map((operation) => operation.workflowId)
    expect(listed).toEqual([newer, older])
    const before = await studioDbos().admission.getWorkflow(older)
    expect(before?.attributes?.admissionOrder).toBeGreaterThan(0)
    const calls = server.calls().length
    expect((await propose(scope, base, older.slice('edit:'.length))).status).toBe(200)
    expect(server.calls().length).toBe(calls)
    expect((await studioDbos().admission.getWorkflow(older))?.attributes).toEqual(before?.attributes)
    expect((await remove(scope.accountId, newer)).status).toBe(204)
    expect(await statusOf(older)).toBeUndefined()
    expect(await statusOf(newer)).toBeUndefined()
  })

  it('reads the newest 20 before loading payloads and discards older edits beyond that page', async () => {
    const scope = await seed()
    const base = await seedSchemaRevision(scope)
    const ids: string[] = []
    for (let i = 0; i < 23; i++) {
      const operationId = randomUUID()
      server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
      expect((await propose(scope, base, operationId)).status).toBe(200)
      ids.unshift(`edit:${operationId}`)
    }
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      // The newest operations are backdated. The oldest has no order, as in an upgraded database.
      await client.query(
        `UPDATE "${schemas.schema}".workflow_status SET created_at = 1000 WHERE workflow_uuid = ANY ($1::text[])`,
        [ids.slice(0, 3)],
      )
      await client.query(
        `UPDATE "${schemas.schema}".workflow_status SET attributes = attributes - 'admissionOrder'
          WHERE workflow_uuid = $1`, [ids.at(-1)],
      )
    } finally {
      await client.end()
    }
    const list = async () => (await operations(scope.accountId, scope.projectContextId, base.extractionSchemaId)).map(item => item.workflowId)
    expect(await list()).toEqual(ids.slice(0, 20))
    expect((await remove(scope.accountId, ids[1]!)).status).toBe(204)
    expect(await list()).toEqual([ids[0]])
    expect(await statusOf(ids.at(-1)!)).toBeUndefined()
  })

  it("a second account can neither list nor cancel nor discard the first account's operations", async () => {
    const alice = await seed()
    const bob = await seedInteractiveScope(packages)
    scopes.push(bob)
    const finished = await finishedGeneration(alice)
    const running = await runningGeneration(alice)

    const foreignListing = await listing(bob.accountId, alice.projectContextId)
    expect(foreignListing.status).toBe(404)
    await expect(foreignListing.json()).resolves.toEqual({ error: { code: 'not_found', message: 'Model operation was not found.' } })
    expect((await remove(bob.accountId, running.workflowId)).status).toBe(404)
    expect((await remove(bob.accountId, finished)).status).toBe(404)

    expect(await statusOf(running.workflowId)).toBe('PENDING')
    expect(await statusOf(finished)).toBe('SUCCESS')
    expect((await operations(alice.accountId, alice.projectContextId)).map((operation) => operation.workflowId)).toEqual([running.workflowId, finished])

    expect((await remove(alice.accountId, running.workflowId)).status).toBe(204)
    await until(async () => (await statusOf(running.workflowId)) === 'CANCELLED', 5_000, 'the workflow to be cancelled')
    expect((await running.response).status).toBe(409)
  })

  it('never restores a cleared instruction on HTTP retry and joins the next conversation exactly once', async () => {
    const { accountId, projectContextId, sourceRepresentationRevisionId } = await seed()
    const store = suggestionResearcherStore(accountId)
    const chat = createChatHandlers(store, () => studioDbos().admission)
    const handler = createPostSchemaChat(store, () => studioDbos().admission)
    const post = (id: string) => {
      const body = new FormData()
      body.append('project_context_id', projectContextId)
      body.append('source_representation_revision_id', sourceRepresentationRevisionId)
      body.append('operation_id', id)
      body.append('message', 'Include the title')
      return handler(new Request('http://local.test/api/schema_chat', { method: 'POST', body }))
    }
    const before = server.calls().length
    const first = randomUUID(), next = randomUUID()
    server.reply({ text: '{"intent":"edit"}' }, { text: '{"intent":"edit"}' })
    expect(await (await post(first)).json()).toEqual({ kind: 'instruction' })
    expect((await chat.DELETE!(new Request(`http://local.test/api/project-contexts/${projectContextId}/chat`, { method: 'DELETE' }))).status).toBe(204)
    expect((await post(first)).status).toBe(409)
    expect(server.calls()).toHaveLength(before + 1)
    expect(await (await post(next)).json()).toEqual({ kind: 'instruction' })
    expect(await (await post(next)).json()).toEqual({ kind: 'instruction' })
    expect(server.calls()).toHaveLength(before + 2)
  })

  it('clears recoverable results atomically without replaying a charged request or interrupting live work', async () => {
    const scope = await seed()
    const { accountId, projectContextId } = scope
    const store = suggestionResearcherStore(accountId)
    const chat = createChatHandlers(store, () => studioDbos().admission)
    const clear = () => chat.DELETE!(new Request(`http://local.test/api/project-contexts/${projectContextId}/chat`, { method: 'DELETE' }))
    const message = { projectChatEntryId: randomUUID(), entry: { kind: 'message', role: 'user', text: 'Keep titles' } }
    await store.appendProjectChatEntries(projectContextId, [message])
    const finished = await finishedGeneration(scope)
    const { workflowId, response } = await runningGeneration(scope)
    expect((await clear()).status).toBe(409)
    expect((await store.listProjectChatEntries(projectContextId, 10))?.length).toBe(1)
    expect(await statusOf(workflowId)).toBe('PENDING')
    server.release()
    expect((await response).status).toBe(200)
    expect((await operations(accountId, projectContextId)).map(row => row.workflowId)).toEqual([workflowId, finished])
    const base = await seedSchemaRevision(scope)
    server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
    const edit = randomUUID()
    expect((await propose(scope, base, edit)).status).toBe(200)
    expect((await clear()).status).toBe(204)
    expect(await store.listProjectChatEntries(projectContextId, 10)).toEqual([])
    expect(await operations(accountId, projectContextId)).toEqual([])
    expect(await operations(accountId, projectContextId, base.extractionSchemaId)).toEqual([])
    expect((await remove(accountId, 'edit:' + edit)).status).toBe(404)
    const before = server.calls().length
    expect((await generate(scope, finished.slice('suggestion:'.length))).status).toBe(409)
    expect((await propose(scope, base, edit)).status).toBe(409)
    expect(server.calls()).toHaveLength(before)
    expect(await statusOf(finished)).toBe('SUCCESS')
    const after = await finishedGeneration(scope)
    expect((await operations(accountId, projectContextId)).map(row => row.workflowId)).toEqual([after])
    expect((await clear()).status).toBe(204)
    expect(await operations(accountId, projectContextId)).toEqual([])
  })

  it('hides a deleted PDF immediately, without retiring the earlier proposal from another PDF', async () => {
    const seeded = await seedSuggestionSources(packages, ['A', 'B'])
    const { researcherAccountId: accountId, projectContextId } = seeded
    const a = { ...seeded.sources[0]!, seeded, projectContextId, accountId }
    const b = { ...seeded.sources[1]!, seeded, projectContextId, accountId }
    scopes.push(a)
    await configureOwnerRoute(accountId, { provider: 'openai-compatible', baseUrl: server.baseUrl, modelId: 'scripted', hasKey: false }, keys)
    const base = await seedSchemaRevision(a)
    const generation = await finishedGeneration(a)
    const edit = async (pdf: InteractiveScope) => {
      const id = randomUUID()
      server.reply({ text: '{"intent":"edit"}' }, { text: ENVELOPE })
      expect((await propose(pdf, base, id, true)).status).toBe(200)
      return 'edit:' + id
    }
    const kept = await edit(b)
    const removed = await edit(a)
    const listed = async () => (await operations(accountId, projectContextId, base.extractionSchemaId)).map(row => row.workflowId)
    expect(await listed()).toEqual([removed, kept])
    await db.orm.public.SourceDocument.where({ id: a.sourceDocumentId }).delete()
    expect(await listed()).toEqual([kept])
    expect(await operations(accountId, projectContextId)).toEqual([])
    for (const id of [generation, removed]) {
      expect((await remove(accountId, id)).status).toBe(404)
      expect(await statusOf(id)).toBe('SUCCESS')
    }
    expect(await listed()).toEqual([kept])
    expect((await remove(accountId, kept)).status).toBe(204)
    expect(await listed()).toEqual([])
  })

  it('after the project is deleted, listing and DELETE are 404', async () => {
    const scope = await seed()
    const finished = await finishedGeneration(scope)
    expect((await operations(scope.accountId, scope.projectContextId)).map((operation) => operation.workflowId)).toEqual([finished])

    await db.orm.public.ProjectContext.where({ id: scope.projectContextId }).delete()

    expect((await listing(scope.accountId, scope.projectContextId)).status).toBe(404)
    expect((await remove(scope.accountId, finished)).status).toBe(404)
    // The history itself outlives the project until garbage collection (M6) removes it.
    expect(await statusOf(finished)).toBe('SUCCESS')
  })
})
