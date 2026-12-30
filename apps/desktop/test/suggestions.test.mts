import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { batchSchemaSuggestionSchema } from '../../studio/shared/batchSchemaSuggestion.contract.ts'
import { Connections } from '../src/connections.ts'
import { DefinitionStore } from '../src/definition.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Reviews } from '../src/reviews.ts'
import { SuggestionStore } from '../src/suggestions.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture } from './archive.mts'

const secret = 'fixture-session-value'
const answer = (fields = { title: 'string' }) => JSON.stringify({
  template: { _description: 'An article', ...fields }, fieldDescriptions: [],
})

async function setup(t: TestContext, respond: (index: number, signal?: AbortSignal) => string | Promise<string> = () => answer()) {
  const { q, lib, root, db } = fixture(t)
  const c = new Connections(q, 'profile', async () => { throw Error('missing') })
  const requests: string[] = []
  const ws = new Workspace(
    q, lib, c, new Engine(q, lib, async () => ({ finished: Promise.resolve(), control() {} })),
    new Reviews(q), async () => {}, render, async () => ({ ready: true }),
    undefined, undefined, undefined, undefined, undefined, async (config, req, signal) => {
      assert.equal(req.stage, 'schema')
      assert.equal(config.id, 'schema-test')
      requests.push(req.user)
      return { text: await respond(requests.length, signal), inputTokens: 10, outputTokens: 10 }
    },
  )
  const call = (method: string, params = {}) => ws.call(method, params)
  const { id: projectId } = await call('createProject', { name: 'Books' })
  const target = await c.add({ provider: 'openai', model: 'schema-test', apiKey: secret })
  c.assign({ schema: target.id })
  async function pdf(name: string, project = projectId) {
    const path = join(root, name + '.pdf')
    writeFileSync(path, '%PDF-1.6\n' + name + '\n%%EOF')
    return call('importPDF', { projectId: project, path, ocr: false })
  }
  const first = await pdf('Alpha')
  const second = await pdf('Beta')
  const sourceRevisionIds = [first.id, second.id]
  const consent = { projectId, expectedTarget: c.effective('schema'), expectedCredentialGenerations: {
    [target.id]: c.credentialGeneration(target.id),
  } }
  const create = (ids = sourceRevisionIds) => call('createSchemaSuggestion', { ...consent, sourceRevisionIds: ids })
  const ref = ({ batchSchemaSuggestionId }) => ({ projectId, batchSchemaSuggestionId })
  const retry = (s, ids = sourceRevisionIds) => call('retrySchemaSuggestion', {
    ...consent, ...ref(s), expectedAttempt: s.attempt, expectedSourceRevisionIds: ids,
  })
  const list = async () => batchSchemaSuggestionSchema.array().parse(await call('listSchemaSuggestions', { projectId }))
  const done = async s => {
    for (let i = 0; i < 200; i++) {
      const row = (await list()).find(r => r.batchSchemaSuggestionId === s.batchSchemaSuggestionId)
      assert.ok(row)
      if (row.executionStatus !== 'RUNNING') return row
      await delay(10)
    }
    throw Error('Suggestion did not finish')
  }
  return { call, lib, c, db, q, pdf, consent, first, second, sourceRevisionIds, create, ref, retry, list, done, requests, projectId, target }
}

test('multiple PDFs read every window, union within documents, then intersect validated definitions and apply once', async t => {
  const ctx = await setup(t)
  const { first, second, lib, requests, create, retry, done, call, ref, projectId, db } = ctx
  const read = lib.documentMarkdown.bind(lib)
  lib.documentMarkdown = id => id === first.id
    ? { markdown: 'A'.repeat(48_000) + 'LAST ARTICLE', pageSpans: [], pageCount: 1 } : read(id)
  const pending = await create()
  assert.equal(pending.executionStatus, 'RUNNING')
  const result = await done(pending)
  assert.equal(result.phase, 'READY', JSON.stringify(result.failure))
  assert.equal(requests.length, 5)
  assert.ok(requests.some(r => r.includes('LAST ARTICLE')))
  assert.ok(requests.some(r => r.includes('Text · 12')))
  assert.ok(requests.some(r => r.includes('WINDOW 2 SCHEMA:') && r.includes('keep every field')))
  assert.match(requests.at(-1)!, /only fields present in every/)
  assert.match(requests.at(-1)!, /DOCUMENT 2 SCHEMA:[\s\S]*"schemaNodes"/)
  assert.equal(result.sourceCoverage?.length, 2)
  assert.ok(result.sourceCoverage.every(r => r.combined && r.sourceCoverage?.complete))
  assert.equal(result.proposal?.schemaNodes[0]?.name, 'title')
  assert.deepEqual(await create([second.id, first.id]), result)
  assert.equal(requests.length, 5)
  const saved = await call('applySchemaSuggestion', ref(result))
  assert.ok(saved.savedSchema)
  const { extractionSchemaId, schemaRevisionId } = saved.savedSchema
  const original = db.prepare('SELECT * FROM schema_revision WHERE id=?').get(schemaRevisionId)
  assert.equal(original.origin, 'suggestion')
  assert.equal(JSON.parse(original.definition).recordScope, null)
  assert.equal(db.prepare('SELECT name FROM extraction_schema WHERE id=?').get(extractionSchemaId).name, 'Suggested from Alpha +1')
  await call('appendSchemaRevision', { projectId, extractionSchemaId, baseRevisionId: schemaRevisionId, definition })
  assert.deepEqual(await call('applySchemaSuggestion', ref(result)), saved)
  const next = await retry(saved)
  assert.equal(next.attempt, 2)
  assert.equal((await retry(saved)).attempt, 2)
  await done(next)
  assert.deepEqual((await call('applySchemaSuggestion', ref(next))).savedSchema, saved.savedSchema)
  assert.equal(db.prepare('SELECT count(*) n FROM schema_revision').get().n, 2)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM batch_schema_suggestion').all()), /LAST ARTICLE|fixture-session-value|schema-test/)
})

test('admission requires consent, current distinct owned revisions and an exact retry selection', async t => {
  const { projectId, call, pdf, first, second, create, done, consent, requests, retry, ref, list } = await setup(t)
  const other = (await call('createProject', { name: 'Other' })).id
  const foreign = await pdf('Other', other)
  await assert.rejects(create([first.id, foreign.id]), /invalid_selection/)
  await assert.rejects(create([first.id, first.id]), /invalid_selection/)
  for (const change of [{ expectedCredentialGenerations: {} }, {
    expectedTarget: { ...consent.expectedTarget, model: 'unconfirmed' },
  }]) await assert.rejects(call('createSchemaSuggestion', {
    ...consent, ...change, sourceRevisionIds: [first.id],
  }), /connection_changed/)
  assert.equal(requests.length, 0)
  assert.deepEqual(await list(), [])
  const s = await done(await create())
  await assert.rejects(call('applySchemaSuggestion', { ...ref(s), projectId: other }), /not_found/)
  await assert.rejects(retry(s, [first.id]), /invalid_selection/)
  const newer = await call('reprocess', { id: first.id, ocr: true })
  await assert.rejects(create(), /invalid_selection/)
  const fresh = await done(await create([newer.id, second.id]))
  assert.notEqual(fresh.selectionKey, s.selectionKey)
  assert.equal((await done(await retry(s))).phase, 'READY')
  assert.doesNotMatch(requests.slice(-3).join(''), /OCR ·/)
  await call('deleteSourceDocument', { projectId, sourceDocumentId: first.documentId })
  await assert.rejects(retry(s), /invalid_selection/)
  assert.equal((await list()).length, 2)
})

test('confirmed deletion cancels suggestions using that PDF and late results stay discarded', async t => {
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<string>()
  t.after(() => release.resolve(answer()))
  const { create, first, second, projectId, call, done, list } = await setup(t, (n, signal) => {
    if (n !== 1) return answer()
    started.resolve(signal!)
    return release.promise
  })
  const batch = await create()
  const signal = await started.promise
  await call('deleteSourceDocument', { projectId, sourceDocumentId: first.documentId, stopExtractions: true })
  assert.ok(signal.aborted)
  release.resolve(answer())
  assert.equal((await done(await create([second.id]))).phase, 'READY')
  const cancelled = (await list()).find(s => s.batchSchemaSuggestionId === batch.batchSchemaSuggestionId)
  assert.equal(cancelled?.failure?.code, 'cancelled')
  assert.equal(cancelled?.savedSchema, null)
})

test('stopping aborts the provider and late results cannot overwrite a retry', async t => {
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<string>()
  const { create, retry, ref, first, projectId, call, done, list } = await setup(t, (n, signal) => {
    if (n !== 1) return answer()
    started.resolve(signal!)
    return release.promise
  })
  const s = await create()
  const signal = await started.promise
  await assert.rejects(call('applySchemaSuggestion', ref(s)), /operation_not_ready/)
  await assert.rejects(call('deleteProject', { id: projectId }), /project_busy/)
  await assert.rejects(call('deleteSourceDocument', { projectId, sourceDocumentId: first.documentId }), /document_busy/)
  await assert.rejects(retry(s), /attempt_conflict/)
  const stopped = await call('stopSchemaSuggestion', ref(s))
  assert.equal(stopped.failure.code, 'cancelled')
  assert.ok(signal.aborted)
  const next = await done(await retry(stopped))
  assert.equal(next.phase, 'READY')
  release.resolve('not JSON')
  await delay(10)
  assert.deepEqual((await list())[0], next)
})

test('failed regeneration retains the applied proposal, and a heterogeneous result clears it without a model merge', async t => {
  const { create, retry, ref, call, done, requests } = await setup(t, n => {
    if (n === 4) throw Error('raw-private-failure')
    return n === 5 ? answer({}) : answer()
  })
  const ready = await done(await create())
  const saved = await call('applySchemaSuggestion', ref(ready))
  const retrying = await retry(saved)
  assert.equal(retrying.savedSchema, null)
  const failed = await done(retrying)
  assert.equal(failed.executionStatus, 'FAILED')
  assert.deepEqual(failed.proposal, saved.proposal)
  assert.deepEqual(failed.savedSchema, saved.savedSchema)
  assert.doesNotMatch(JSON.stringify(failed), /raw-private/)
  const empty = await done(await retry(failed))
  assert.equal(empty.phase, 'HETEROGENEOUS')
  assert.equal(requests.length, 6)
  assert.equal(empty.proposal, null)
  assert.equal(empty.savedSchema, null)
  await assert.rejects(retry(ready), /attempt_conflict/)
})

test('batch scans every source before dispatch and rejects unsafe intermediate model output before merge', async t => {
  const { lib, done, create, retry, requests, db } = await setup(t, () => answer({ [secret]: 'string' }))
  const read = lib.documentMarkdown.bind(lib)
  let reads = 0
  lib.documentMarkdown = id => ++reads === 2 ? {
    markdown: 'X'.repeat(47_996) + secret, pageSpans: [], pageCount: 1,
  } : read(id)
  const failed = await done(await create())
  assert.equal(failed.failure?.code, 'secret_in_message')
  assert.equal(requests.length, 0)
  lib.documentMarkdown = read
  assert.equal((await done(await retry(failed))).failure?.code, 'secret_in_message')
  assert.equal(requests.length, 1)
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM batch_schema_suggestion').all()).includes(secret))
})

test('a credential change while waiting for the last response blocks publication', async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  const { done, create, first, c, target } = await setup(t, () => { started.resolve(); return release.promise })
  const pending = await create([first.id])
  await started.promise
  await c.forget(target.id)
  release.resolve(answer())
  const failed = await done(pending)
  assert.equal(failed.failure?.code, 'connection_changed')
  assert.equal(failed.proposal, null)
})

test('batch accepts more than five PDFs without expanding the interactive limit and recovers interrupted work without dispatch', async t => {
  const { q, pdf, call, create, done, requests, projectId, sourceRevisionIds } = await setup(t)
  for (const suffix of ['C', 'D', 'E', 'F']) sourceRevisionIds.push((await pdf(suffix)).id)
  await assert.rejects(call('generateSchema', { projectId, operationId: randomUUID(), sourceRevisionIds }))
  const row = await done(await create())
  assert.equal(row.sourceCoverage?.length, 6)
  assert.equal(requests.length, 7)
  const store = new SuggestionStore(q, new DefinitionStore(q))
  store.retry(projectId, row.batchSchemaSuggestionId, row.attempt, sourceRevisionIds)
  const reopened = new SuggestionStore(q, new DefinitionStore(q))
  const recovered = reopened.get(projectId, row.batchSchemaSuggestionId)
  assert.equal(recovered.failure?.code, 'interrupted')
  assert.equal(recovered.phase, 'READY')
  assert.equal(requests.length, 7)
})

test('a different proposal creates a named sibling and keeps the original schema intact', async t => {
  const { call, ref, create, done, retry, db } = await setup(t, n =>
    n <= 3 ? answer() : answer({ title: 'integer' }))
  const first = await call('applySchemaSuggestion', ref(await done(await create())))
  const retrying = await retry(first)
  assert.equal(retrying.savedSchema, null)
  const second = await call('applySchemaSuggestion', ref(await done(retrying)))
  assert.notEqual(first.savedSchema.extractionSchemaId, second.savedSchema.extractionSchemaId)
  assert.deepEqual(db.prepare('SELECT name FROM extraction_schema ORDER BY ordinal').all().map(row => row.name),
    ['Suggested from Alpha +1', 'Suggested from Alpha +1 (2)'])
  assert.equal(db.prepare('SELECT count(*) n FROM schema_revision WHERE revisionNumber=1').get().n, 2)
})

test('the bytes read after screening must still match the approved source', async t => {
  const { first, lib, done, create, requests } = await setup(t)
  const read = lib.documentMarkdown.bind(lib)
  let reads = 0
  lib.documentMarkdown = id => ++reads === 1 ? read(id) : { ...read(id), markdown: 'Modified' }
  assert.equal((await done(await create([first.id]))).failure?.code, 'invalid_source')
  assert.deepEqual(requests, [])
})

test('drain waits for suggestion cancellation and persists the interruption', async t => {
  const started = Promise.withResolvers<void>()
  const { create, call, db } = await setup(t, async (_n, signal) => {
    started.resolve()
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
    return answer()
  })
  await create()
  await started.promise
  await call('drain')
  const row = db.prepare('SELECT * FROM batch_schema_suggestion').get()
  assert.equal(row.status, 'FAILED')
  assert.equal(row.failure, 'interrupted')
  assert.equal(row.proposal, null)
})
