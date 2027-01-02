import { test } from 'node:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import { reading } from './reading.mts'
import { fixture, definition, restorePreV11Index } from './archive.mts'
import { Connections, sameModelConfig } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { Library } from '../src/library.ts'
import { Reviews } from '../src/reviews.ts'
import { render } from '../src/export.ts'
import { Workspace } from '../src/workspace.ts'
import { Preparation } from '../src/preparation.ts'
import { models } from '../src/models.ts'
import type { CodexAuthController, complete, listHttpModels } from '../src/transport.ts'
const key = 'private-secret-0101'
function start(
  t,
  action?,
  preparation?,
  options?: {
    weights?
    codexModels?
    codexAuth?: CodexAuthController
    send?: typeof complete
    httpModels?: typeof listHttpModels
  },
) {
  const { q, lib, root, file } = fixture(t, action)
  const probes = [],
    starts = [],
    weightCalls = []
  const c = new Connections(q, 'profile', async () => {
    throw Error('missing')
  })
  const engine = new Engine(q, lib, async (job) => {
    starts.push(job)
    return {
      finished: Promise.resolve().then(() =>
        q.publish(
          job,
          1,
          {
            answers: {},
            snapshot: {
              records: [{ title: 'Atlante' }],
              values: [{
                id: 'text', recordId: 'article', fieldId: 'one', path: ['title'], modelValue: 'Atlante',
                selectionId: job.inputs.selectionId, schemaRevisionId: job.inputs.schemaRevisionId,
                node: definition.schemaNodes[0], processing: 'saved', grounding: 'ungrounded', evidence: [], lineage: [],
              }],
              coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
            },
          },
          true,
        ),
      ),
      control() {},
    }
  })
  const reviews = new Reviews(q)
  const app = new Workspace(
    q,
    lib,
    c,
    engine,
    reviews,
    async (config) => {
      probes.push(config)
    },
    render,
    async (ocr, ocrModel) => {
      weightCalls.push({ ocr, ocrModel })
      return options?.weights ? options.weights(ocr, ocrModel) : { ready: true }
    },
    undefined,
    preparation,
    options?.codexModels,
    options?.codexAuth,
    undefined,
    options?.send,
    options?.httpModels,
    undefined,
    undefined,
    null, // Never inspect a developer's Claude CLI when loading test configuration.
  )
  const call = (m, p = {}) => app.call(m, p)
  return { call, q, lib, file, root, c, engine, probes, starts, reviews, weightCalls }
}
async function approveTitle(call: ReturnType<typeof start>['call'], id: string) {
  const page = await call('decide', {
    id, version: 1, revision: 0, valueId: 'text', decision: { action: 'APPROVED' },
  })
  await call('finalize', { id, version: 1, revision: page.revision })
}
async function project(t, options?: Parameters<typeof start>[3]) {
  const service = start(t, undefined, undefined, options),
    { file, call } = service
  const { id: projectId } = await call('createProject', { name: 'Book' })
  const { id } = await call('importPDF', { projectId, path: file, ocr: false })
  const target = await call('addConnection', { provider: 'openai', model: 'test', apiKey: key })
  await call('assign', { extract: target.id, chat: target.id })
  const rev = await call('initializeSchemaRevision', {
    projectId,
    name: 'Book Template',
    origin: 'researcher-edit',
    summary: 'Initial template',
    definition,
  })
  const schemaId = rev.id
  const extractionSchemaId = rev.extractionSchemaId
  const request = { request: randomUUID(), sourceIds: [id], projectId, schemaId, mode: 'sample', target }
  return { ...service, projectId, id, target, schemaId, extractionSchemaId, request }
}
test('scan positioning has no session switch or configurable executable path', async t => {
  const { call, q } = start(t)
  assert.ok(!('scanMarks' in await call('state')))
  await assert.rejects(call('setScanMarks', { enabled: true }))
  await assert.rejects(call('setScanMarks', { enabled: true, directory: 'untrusted' }))
  assert.equal(q.db.prepare("SELECT count(*) n FROM preference WHERE key LIKE '%scan%'").get().n, 0)
})

test('RapidOCR RPC accepts only the offered revision and cannot change the import OCR preference', async t => {
  const root = mkdtempSync(join(tmpdir(), 'free-ws-rapidocr-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const transfers = []
  const preparation = new Preparation(root, async (_, assets) => { transfers.push(assets) })
  const { call } = start(t, undefined, preparation)
  const state = await call('state')
  const kind = 'rapidocr'
  const item = state.modelInventory.find(entry => entry.kind === kind)
  assert.equal(item.repo, 'pypi/rapidocr')
  assert.equal(item.installed, false)
  const request = { kind, revision: item.revision }
  await assert.rejects(call('setPreferences', { ocrModel: kind }))
  await assert.rejects(call('downloadWeights', { ...request, directory: root }))
  await assert.rejects(call('downloadWeights', { items: [{ ...request, url: 'https://other.invalid/' }] }))
  await assert.rejects(call('downloadWeights', { ...request, revision: models.surya.revision }))
  assert.deepEqual(await call('verifyWeights', { kind }), { kind, valid: false })
  assert.equal(transfers.length, 0)
  await call('downloadWeights', request)
  await preparation.finish()
  assert.equal(transfers.length, 1)
  assert.equal(transfers[0].length, 1)
  assert.equal(transfers[0][0].repo, item.repo)
  assert.deepEqual((await call('state')).preferences, state.preferences)
})

test('RPC strict method boundary', async (t) => {
  const { call } = start(t)
  for (const fn of [
    'constructor',
    '__proto__',
    'toString',
    'call',
    'execute',
    'select',
    'add',
    'then',
    'load',
    'reset',
    'conversation',
    'ask',
    'saveSchema',
    'approveSchema',
    'saveDefinition',
    'approveDefinition',
  ])
    await assert.rejects(call(fn, {}), /invalid_request/)
  await assert.rejects(call('createProject', { name: 123 }))
  assert.deepEqual((await call('state')).projects, [])
})
test('Markdown reads one verified page of the requested revision after reprocessing', async (t) => {
  const { call, id, lib } = await project(t)
  const { runDir } = lib.source(id)
  const current = await call('reprocess', { id, ocr: true })
  const page = { page: 2, pageCount: 12, complete: true }
  assert.deepEqual(await call('markdown', { id: current.id, page: 2 }), { ...page, markdown: 'OCR · 2' })
  for (const params of [{ id, page: 0 }, { id, page: 13 }, { id, page: '1' }, { id, page: 1, path: runDir }])
    await assert.rejects(call('markdown', params))
  appendFileSync(join(runDir, 'result', 'pages', '1.json'), ' ')
  await assert.rejects(call('markdown', { id, page: 1 }), /invalid_source/)
  assert.deepEqual(await call('markdown', { id, page: 2 }), { ...page, markdown: 'Text · 2' })
  appendFileSync(join(runDir, 'result', 'result.json'), ' ')
  await assert.rejects(call('markdown', { id, page: 2 }), /invalid_source/)
})
test('visibility, isolated immutable copy, rename and delete', async (t) => {
  const { call, id, projectId, lib } = await project(t)
  await call('renameProject', { id: projectId, name: 'New' })
  const data = await call('state', { projectId })
  assert.equal(data.projects[0].name, 'New')
  assert.equal(data.sources[0].id, id)
  assert.doesNotMatch(JSON.stringify(data), /runDir|"pdf":|private-secret|archive.sqlite/)
  assert.equal(await call('pdf', { id }), lib.source(id).pdf)
  const source = await call('reprocess', { id, ocr: true })
  assert.notEqual(source.id, id)
  assert.doesNotMatch(JSON.stringify(source), /runDir|"pdf":/)
  await call('deleteProject', { id: projectId })
  assert.equal((await call('state')).projects.length, 0)
})
test('home lists the current source for each project without exposing its contents or historical revisions', async t => {
  const { call, id, projectId, schemaId, request, engine } = await project(t)
  const { id: empty } = await call('createProject', { name: 'Empty' })
  async function summary() {
    const { projects, sources, jobs, schemas, extractionSchemas } = await call('state')
    assert.deepEqual([sources, jobs, schemas, extractionSchemas], [[], [], [], []])
    assert.equal(projects[1].id, empty)
    assert.equal(projects[1].summary.phase, 'upload')
    assert.equal(projects[0].sourceDocumentCount, 1)
    return projects[0].summary
  }
  assert.equal((await summary()).phase, 'pilot')
  const [jobId] = await call('admit', request)
  await engine.idle()
  assert.equal((await summary()).phase, 'pilot')
  await approveTitle(call, jobId)
  assert.equal((await summary()).phase, 'approve')
  await call('stabiliseSchemaRevision', { schemaRevisionId: schemaId })
  assert.equal((await summary()).phase, 'review')
  const latest = await call('reprocess', { id, ocr: true })
  const data = await call('state', { projectId })
  assert.equal(data.projectId, projectId)
  assert.deepEqual(data.projectSources, [{
    id: latest.id,
    documentId: latest.documentId,
    projectId,
    name: latest.name,
    createdAt: latest.createdAt,
    pageCount: 12,
  }])
  assert.equal(data.extractionSchemas.length, 1)
  assert.equal(data.extractionSchemas[0].name, 'Book Template')
  assert.equal(data.jobs[0].inputs.sourceRevisionId, id)
  assert.equal(data.jobs[0].documentId, latest.documentId)
  const current = await summary()
  assert.equal(current.phase, 'batch')
  assert.equal(current.extractionCount, 1)
  assert.equal(current.staleSourceDocumentCount, 1)
  assert.equal(current.pendingExtractionSourceDocumentCount, 1)
  assert.equal(current.currentSchemaRevisionReviewed, true)
  await call('deleteProject', { id: projectId })
  assert.deepEqual((await call('state')).projectSources, [])
})
test('WIP draft allows null scope and empty fields while admit enforces executable schema', async (t) => {
  const { call, projectId, id, target } = await project(t)
  for (const invalid of [{}, null])
    await assert.rejects(call('initializeSchemaRevision', { projectId, definition: invalid }), /invalid_schema/)
  const noScope = await call('initializeSchemaRevision', {
    projectId,
    name: 'WIP No Scope',
    definition: { ...definition, recordScope: null },
  })
  const emptyFields = await call('initializeSchemaRevision', {
    projectId,
    name: 'WIP Empty Fields',
    definition: { ...definition, schemaNodes: [] },
  })
  await assert.rejects(
    call('admit', { request: randomUUID(), sourceIds: [id], projectId, schemaId: noScope.id, mode: 'single', target }),
    /missing_scope/,
  )
  await assert.rejects(
    call('admit', { request: randomUUID(), sourceIds: [id], projectId, schemaId: emptyFields.id, mode: 'single', target }),
    /invalid_schema/,
  )
  assert.equal((await call('state', { projectId })).schemas.length, 3)
})
test('only explicit probe loads secrets', async (t) => {
  const { call, probes, projectId, target } = await project(t)
  const data = await call('state', { projectId })
  assert.equal(data.roles.extract.id, target.id)
  assert.equal(data.roles.chat.id, target.id)
  assert.equal(data.connections[0].id, target.id)
  assert.equal(await call('keyring'), 'missing')
  assert.equal(probes.length, 0)
  await call('probe', { id: target.id })
  assert.equal(probes[0].apiKey, key)
  await call('forget', { id: target.id })
  await assert.rejects(call('probe', { id: target.id }))
  assert.equal(probes.length, 1)
})
test('target must match full consent and assignment', async (t) => {
  const { call, target, request, starts } = await project(t)
  for (const change of [
    { model: 'else' },
    { baseUrl: 'https://example.invalid' },
    { id: randomUUID() },
    { provider: 'openai-compatible' },
    { credential: 'none' },
    { maxTokens: 1 },
  ]) {
    await assert.rejects(call('admit', { ...request, target: { ...target, ...change } }))
  }
  await call('assign', { extract: null })
  await assert.rejects(call('admit', request))
  assert.equal(starts.length, 0)
})
test('workspace keeps the producing template until a changed selection actually publishes', async t => {
  const { call, projectId, schemaId, extractionSchemaId, request, engine, q } = await project(t)
  const [id] = await call('admit', { ...request, mode: 'single' })
  await engine.idle()
  await approveTitle(call, id)
  const b = await call('initializeSchemaRevision', {
    projectId, name: 'Second', origin: 'researcher-edit', summary: 'Initial', definition,
  })
  const head = q.get(id)
  const pending = q.stageSelection(id, head.controlVersion, { ...head.inputs, schemaRevisionId: b.id, selectionId: randomUUID() })
  q.adoptSelection(id, pending.controlVersion, pending.selectionId, [])
  const state = async () => (await call('state', { projectId })).jobs[0]
  const paused = await state()
  assert.equal(paused.inputs.schemaRevisionId, b.id)
  assert.equal(paused.extractionSchemaId, extractionSchemaId)
  assert.equal(paused.resultSchemaRevisionId, schemaId)
  assert.equal(paused.reviewedSchemaRevisionId, schemaId)
  q.durableCommand(id, { id: randomUUID(), action: 'resume', expectedVersion: q.get(id).controlVersion })
  const run = q.claim()!
  const previous = q.latest(id)!.snapshot
  const values = previous.values.map(value => ({ ...value, selectionId: pending.selectionId, schemaRevisionId: b.id }))
  q.publish(run, 1, { answers: {}, snapshot: { records: previous.records, values, coverage: { processingComplete: true } } }, true)
  const after = await state()
  assert.equal(after.extractionSchemaId, b.extractionSchemaId)
  assert.deepEqual(after.templateChanges, [
    { from: 1, extractionSchemaId }, { from: 2, extractionSchemaId: b.extractionSchemaId },
  ])
  const headB = q.get(id)
  const same = q.stageSelection(id, headB.controlVersion, { ...headB.inputs, selectionId: randomUUID() })
  q.adoptSelection(id, same.controlVersion, same.selectionId, [])
  q.resume(id)
  const repeated = q.claim()!
  const snapshot = { records: previous.records, values: values.map(value => ({ ...value, selectionId: same.selectionId })) }
  q.publish(repeated, 1, { answers: {}, snapshot: { ...snapshot, coverage: { processingComplete: false } } })
  q.publish(q.get(id), 2, { answers: {}, snapshot: { ...snapshot, coverage: { processingComplete: true } } }, true)
  assert.deepEqual((await state()).templateChanges, after.templateChanges)
})

test('a displaced completion is reviewable in History without approving either template', async t => {
  const { call, projectId, schemaId, extractionSchemaId, request, engine, q } = await project(t)
  const [id] = await call('admit', { ...request, mode: 'single' })
  await engine.idle()
  const b = await call('initializeSchemaRevision', {
    projectId, name: 'Second', origin: 'researcher-edit', summary: 'Initial', definition,
  })
  const head = q.get(id)
  const next = q.stageSelection(id, head.controlVersion, { ...head.inputs, schemaRevisionId: b.id, selectionId: randomUUID() })
  q.adoptSelection(id, next.controlVersion, next.selectionId, [])
  q.resume(id)
  const run = q.claim()!
  q.publish(run, 1, { answers: {}, snapshot: { records: [{}], values: [], coverage: { processingComplete: false } } })
  q.finish(run)
  const check = async (reviewed: boolean) => {
    const listing = await call('listProjectExtractions', { projectId })
    assert.deepEqual(listing.latestExtractions, [], 'a review on A does not promote the partial result on B')
    assert.deepEqual(listing.coveredSourceRevisions.map(pair => pair.schemaRevisionId), [schemaId])
    assert.deepEqual(listing.coveredSourceRevisions[0].earlierResult, { extractionId: id, snapshotVersion: 1, reviewed })
    const summaries = (await call('state', { projectId })).projects.find(p => p.id === projectId).schemaSummaries
    const a = summaries.find(s => s.extractionSchemaId === extractionSchemaId)
    assert.equal(a.pendingExtractionSourceDocumentCount, 0)
    assert.equal(a.extractedSourceDocumentCount, 1)
    assert.equal(a.reviewedSourceDocumentCount, reviewed ? 1 : 0)
    assert.equal(a.reviewed, false)
    const other = summaries.find(s => s.extractionSchemaId === b.extractionSchemaId)
    assert.equal(other.pendingExtractionSourceDocumentCount, 1)
    assert.equal(other.reviewedSourceDocumentCount, 0)
    assert.equal(other.reviewed, false)
  }
  await check(false)
  await call('durableSaveCorrection', {
    id, valueId: 'text', snapshotVersion: 1, expectedRevision: 0, action: 'APPROVED', evidence: [],
  })
  await call('durableFinalize', { id, snapshotVersion: 1, feedbackVersion: 1 })
  await check(true)
  await assert.rejects(call('stabiliseSchemaRevision', { schemaRevisionId: schemaId }), /schema_not_ready_to_stabilise/)
  await call('durableSaveCorrection', {
    id, valueId: 'text', snapshotVersion: 1, expectedRevision: 1, action: 'EDITED', value: 'Revised', evidence: [],
  })
  assert.equal((await call('durablePage', { id, snapshotVersion: 1 })).review.changed, true)
  await check(false)
  assert.deepEqual((await call('listProjectExtractions', { projectId })).reviewedExtractions[0].review,
    { snapshotVersion: 1, feedbackVersion: 1 })
  await call('durableFinalize', { id, snapshotVersion: 1, feedbackVersion: 2 })
  await check(true)
})

test('single/pilot before approval, finalised-review first approval, sibling re-approval, and batch gate', async (t) => {
  const { call, projectId, target, schemaId, extractionSchemaId, request, engine, starts, q } = await project(t)
  await assert.rejects(call('stabiliseSchemaRevision', { schemaRevisionId: schemaId }), /schema_not_ready_to_stabilise/)
  await assert.rejects(call('admit', { ...request, mode: 'batch' }), /schema_unapproved/)
  // Single-document extraction is allowed before approval
  const ids = await call('admit', { ...request, mode: 'single' })
  await engine.idle()
  assert.deepEqual(ids, [starts[0].id])
  // Unfinalized completion still blocks first approval and reports reviewed: false
  assert.equal((await call('state', { projectId })).jobs[0].reviewed, false)
  await assert.rejects(call('stabiliseSchemaRevision', { schemaRevisionId: schemaId }), /schema_not_ready_to_stabilise/)
  await approveTitle(call, ids[0])
  assert.equal((await call('state', { projectId })).jobs[0].reviewed, true)
  assert.equal((await call('state', { projectId })).jobs[0].reviewedSchemaRevisionId, schemaId)
  const approved = await call('stabiliseSchemaRevision', { schemaRevisionId: schemaId })
  assert.equal(approved.approved, true)
  assert.ok(approved.stabilisedAt)
  // Full batch extraction is allowed once approved
  await call('admit', { ...request, request: randomUUID(), mode: 'batch' })
  await engine.idle()
  // Sibling revision on the same template re-approves immediately without a new finalized review
  const rev2 = await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId,
    baseRevisionId: schemaId,
    origin: 'researcher-edit',
    summary: 'Add subtitle',
    definition: {
      ...definition,
      schemaNodes: [...definition.schemaNodes, { id: 'two', type: 'string', name: 'subtitle' }],
    },
  })
  const reapproved = await call('stabiliseSchemaRevision', { schemaRevisionId: rev2.id })
  assert.equal(reapproved.approved, true)
  assert.ok(reapproved.stabilisedAt)
  q.latest = () => {
    throw Error('snapshot read during poll')
  }
  const data = await call('state', { projectId })
  assert.equal(data.jobs.length, 2)
  const job = data.jobs[0]
  assert.equal(job.id, starts[1].id)
  assert.equal(job.reviewed, false)
  assert.equal(data.jobs[1].reviewed, true)
  assert.equal(job.inputs.target.id, target.id)
  assert.equal(job.unknown, 0)
  assert.equal(job.version, 1)
  assert.equal(data.active, false)
  assert.doesNotMatch(JSON.stringify(data), /runDir|"pdf":|answers|private-secret/)
  assert.equal((await call('state')).jobs.length, 0)
})
test('pause, confirm, resume cannot redirect', async (t) => {
  const { call, projectId, schemaId, target, request, q, engine } = await project(t)
  const { id } = q.admit('enqueue', {
    ...request,
    projectId,
    schemaRevisionId: schemaId,
    sourceRevisionId: request.sourceIds[0],
    strategy: 'ARTICLE',
    generation: 'gen',
    selectionId: 'a',
    model: target.model,
  })
  await call('control', { id, intent: 'PAUSE' })
  assert.equal(q.get(id).state, 'paused')
  await assert.rejects(call('resume', { id, confirmedUnknown: true, target: { ...target, model: 'other' } }))
  assert.equal(q.get(id).state, 'paused')
  await call('resume', { id, confirmedUnknown: false })
  await engine.idle()
  assert.equal(q.get(id).state, 'failed')
  assert.equal(q.get(id).inputs.target.model, target.model)
})
test('resumeBatch returns safe per-item errors for unavailable, completed and failed resumes', async t => {
  const { call, request, engine, q } = await project(t)
  const [id] = await call('admit', request)
  await engine.idle()
  const missing = randomUUID()
  const { results } = await call('resumeBatch', { items: [{ id }, { id: missing }] })
  assert.deepEqual(results.map(({ ok, code, message }) => [ok, code, message]), [
    [false, 'invalid_command', 'invalid_command'],
    [false, 'unknown_extraction', 'unknown_extraction'],
  ])
  assert.equal(q.get(id).state, 'complete')

  // Even a private diagnostic that looks like a well-formed code must stay in the sidecar.
  t.mock.method(engine, 'resume', () => { throw Error('private_provider_detail') })
  const failed = await call('resumeBatch', { items: [{ id }] })
  assert.equal(failed.results[0].code, 'unexpected_error')
  assert.equal(failed.results[0].message, 'unexpected_error')
  assert.doesNotMatch(JSON.stringify(failed), /private_provider_detail/)
})
test('versioned review and CSV', async (t) => {
  const { q, call, projectId } = await project(t)
  const { inputs, snapshot, answers } = reading()
  inputs.projectId = projectId
  const { id } = q.admit('review', inputs)
  q.publish(q.claim(), 1, { snapshot, answers }, true)
  const page = await call('review', { id })
  assert.equal(page.values.length, 4)
  const pin = { id, version: page.version, revision: page.revision }
  const change = { ...pin, valueId: page.values.at(-1).id, decision: { action: 'EDITED', value: 1892 } }
  const next = await call('decide', change)
  assert.equal(next.revision, 1)
  await assert.rejects(call('decide', change))
  await assert.rejects(call('finalize', { ...pin, revision: 1 }))
  for (const revision of [0, 1]) {
    const original = await call('export', { ...pin, revision, format: 'csv' })
    assert.match(Buffer.from(original, 'base64').toString('utf8'), revision ? /A02,1892/ : /A02,1891/)
  }
  await assert.rejects(call('export', { id, format: 'csv' }))
  await assert.rejects(call('export', { ...pin, format: 'sql' }))
})
test('preparing exit freezes admission and cancel restores', async (t) => {
  const { call, request } = await project(t)
  assert.equal(await call('prepareExit'), false)
  await assert.rejects(call('admit', request))
  await assert.rejects(call('createProject', { name: 'Ghost' }))
  await call('cancelExit')
  const p = await call('createProject', { name: 'Back' })
  assert.ok(p.id)
  const draining = await call('prepareExit')
  assert.equal(draining, false)
  assert.equal((await call('drain')) ?? null, null)
})
test('active import counts on exit and drain waits for it', async (t) => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers()
  const { call, file } = start(t, async () => {
    started.resolve()
    await gate.promise
  })
  const { id: projectId } = await call('createProject', { name: 'X' })
  const loading = call('importPDF', { projectId, path: file, ocr: false })
  await started.promise
  assert.equal((await call('state')).active, true)
  assert.equal(await call('prepareExit'), true)
  let finished = false
  const close = call('drain').then(() => (finished = true))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(finished, false)
  gate.resolve()
  await loading
  await close
  assert.equal(finished, true)
})
test('failed save does not claim successful shutdown', async (t) => {
  const { call, engine } = start(t)
  engine.drain = async () => {
    throw Error('save_failed')
  }
  await call('prepareExit')
  await assert.rejects(call('drain'))
  await call('cancelExit')
  assert.ok((await call('createProject', { name: 'retry' })).id)
})
test('exit confirmation counts a transfer, cancellation of exit keeps it running and draining waits for disk', async (t) => {
  const { promise, resolve } = Promise.withResolvers()
  let controller
  const preparation = new Preparation('private-directory', async (dir, files, signal, progress) => {
    controller = signal
    progress(1600)
    await promise
  })
  const { call } = start(t, undefined, preparation)
  const request = { kind: 'layout', revision: models.layout.revision }
  assert.equal((await call('state')).preparation, null)
  await assert.rejects(call('downloadWeights', { ...request, url: 'https://other.invalid' }))
  await call('downloadWeights', request)
  const status = await call('state')
  assert.equal(status.active, true)
  assert.equal(status.preparation.bytes, 1600)
  assert(!JSON.stringify(status).includes('private-directory'))
  await assert.rejects(call('cancelDownload', { kind: 'layout' }))
  assert.equal(await call('prepareExit'), true)
  await call('cancelExit')
  assert(!controller.aborted)
  await assert.rejects(call('downloadWeights', request), /download_busy/)
  assert.equal(await call('prepareExit'), true)
  let done = false
  const drain = call('drain').then(() => { done = true })
  await new Promise(setImmediate)
  assert.equal(done, false)
  assert(controller.aborted)
  await assert.rejects(call('downloadWeights', request), /draining/)
  resolve()
  await drain
  const ended = await call('state')
  assert.equal(ended.active, false)
  assert.equal(ended.preparation.state, 'cancelled')
})

test('codexModels RPC, strict validation, and saving discovered Codex model connection', async (t) => {
  const fallback = start(t)
  assert.deepEqual(await fallback.call('codexModels'), { status: 'not_installed', models: [] })

  const catalog = {
    status: 'ready',
    models: [
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', isDefault: true },
      { id: 'gpt-5.1-codex-mini', label: 'GPT-5.1 Codex Mini', isDefault: false },
    ],
  }
  const { call } = start(t, undefined, undefined, { codexModels: async () => catalog })
  await assert.rejects(call('codexModels', { unexpected: true }))
  const reply = await call('codexModels')
  assert.deepEqual(reply, catalog)
  const target = await call('addConnection', { provider: 'codex-cli', model: reply.models[0].id })
  await call('assign', { extract: target.id })
  const state = await call('state')
  assert.equal(state.roles.extract.model, 'gpt-5.3-codex')
})

test('model settings preserve automatic OCR until an engine is explicitly selected, and Reset restores it', async t => {
  const inventory = [{ kind: 'ocr', installed: false }, { kind: 'surya', installed: false }]
  const { call } = start(t, undefined, { inventory: () => inventory, read: () => null })
  const load = () => call('providerConfigLoad')
  const apply = async (ocr?: string) => {
    const { config, configRevision } = await load()
    await call('providerConfigApply', {
      expectedConfigRevision: configRevision,
      config: { ...config, ingestionModels: { layout: 'heron_101', ...(ocr ? { ocr } : {}) } },
    })
  }
  const initial = await load()
  assert.equal(initial.ocrModel, null)
  assert.equal(initial.config.ingestionModels.ocr, undefined)
  await call('providerConfigApply', {
    expectedConfigRevision: initial.configRevision,
    config: { ...initial.config, extractionSettings: { article: { grounding: 'off' } } },
  })
  inventory[0].installed = true
  const auto = await load()
  assert.equal(auto.ingestionListing.defaults.ocr, 'granite_docling_v2_2b')
  assert.equal(auto.config.ingestionModels.ocr, undefined)
  assert.equal((await call('state')).preferences.ocrModel, 'granite_docling_v2_2b')
  await apply('surya')
  assert.equal((await call('state')).preferences.ocrModel, 'surya')
  assert.equal((await load()).config.ingestionModels.ocr, 'surya')
  await apply()
  assert.equal((await load()).ocrModel, null)
  assert.equal((await call('state')).preferences.ocrModelChosen, false)
  assert.equal((await call('state')).preferences.ocrModel, 'granite_docling_v2_2b')
})

test('preferences, wizardNeeded logic, batch downloadWeights, verifyWeights, deleteWeights, and ocrModel passthrough', async (t) => {
  const modelDir = mkdtempSync(join(tmpdir(), 'free-ws-models-'))
  t.after(() => rmSync(modelDir, { recursive: true, force: true }))
  const ocrFolder = join(modelDir, models.ocr.revision, models.ocr.repo.replace('/', '--'))
  mkdirSync(ocrFolder, { recursive: true })
  for (const file of models.ocr.files) {
    const fp = join(ocrFolder, file.name)
    writeFileSync(fp, '')
    truncateSync(fp, file.size)
  }

  const preparation = new Preparation(modelDir, async () => {})
  const { call, file, weightCalls, q } = start(t, undefined, preparation)

  // Granite installed and Surya absent -> default ocrModel is granite_docling_v2_2b, ocrModelChosen is false, wizardNeeded is true
  let st = await call('state')
  assert.equal(st.preferences.ocrModel, 'granite_docling_v2_2b')
  assert.equal(st.preferences.ocrModelChosen, false)
  assert.equal(st.preferences.wizardNeeded, true)
  assert.equal(st.modelInventory.find((i) => i.kind === 'ocr').installed, true)
  assert.equal(st.modelInventory.find((i) => i.kind === 'surya').installed, false)

  await assert.rejects(call('setPreferences', { ocrModel: 'invalid' }))
  await assert.rejects(call('setPreferences', { extra: 1 }))
  const updated = await call('setPreferences', { setupWizard: { completed: true }, ocrModel: 'surya' })
  assert.deepEqual(updated, {
    setupWizard: { completed: true, skipped: false },
    ocrModel: 'surya',
    ocrModelChosen: true,
    wizardNeeded: false,
  })
  // Nullish ocrModel preserves saved preference
  const kept = await call('setPreferences', { setupWizard: { skipped: true }, ocrModel: null })
  assert.equal(kept.ocrModel, 'surya')
  assert.equal(kept.ocrModelChosen, true)

  await call('weights', { ocr: true })
  await call('weights', { ocr: true, ocrModel: null })
  await call('weights', { ocr: true, ocrModel: 'granite_docling_v2_2b' })
  assert.deepEqual(weightCalls, [
    { ocr: true, ocrModel: 'surya' },
    { ocr: true, ocrModel: 'surya' },
    { ocr: true, ocrModel: 'granite_docling_v2_2b' },
  ])

  const { id: projectId } = await call('createProject', { name: 'P' })
  const src = await call('importPDF', { projectId, path: file, ocr: true, ocrModel: 'surya' })
  const re = await call('reprocess', { id: src.id, ocr: true, ocrModel: null })
  assert.notEqual(re.id, src.id)

  // Upgraded archive with an existing document and no saved setupWizard row has wizardNeeded === false
  q.write(() => q.db.exec("DELETE FROM preference WHERE key='setupWizard'"))
  assert.equal((await call('state')).preferences.wizardNeeded, false)

  await call('downloadWeights', {
    items: [
      { kind: 'layout', revision: models.layout.revision },
      { kind: 'surya', revision: models.surya.revision },
    ],
  })
  await preparation.finish()
  st = await call('state')
  assert.equal(st.preparation.state, 'ready')
  assert.equal(st.preparation.queue.length, 2)

  assert.deepEqual(await call('verifyWeights', { kind: 'ocr' }), { kind: 'ocr', valid: false })
  await call('deleteWeights', { kind: 'ocr' })
  st = await call('state')
  assert.equal(st.modelInventory.find((i) => i.kind === 'ocr').installed, false)
})

test('verifyWeights and deleteWeights reject while importPDF is active', async (t) => {
  const modelDir = mkdtempSync(join(tmpdir(), 'free-ws-busy-'))
  t.after(() => rmSync(modelDir, { recursive: true, force: true }))
  const preparation = new Preparation(modelDir)
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers()
  const { call, file } = start(
    t,
    async () => {
      started.resolve()
      await gate.promise
    },
    preparation,
  )
  const { id: projectId } = await call('createProject', { name: 'Busy' })
  const importing = call('importPDF', { projectId, path: file, ocr: false })
  await started.promise
  await assert.rejects(call('verifyWeights', { kind: 'layout' }), /download_busy/)
  await assert.rejects(call('deleteWeights', { kind: 'layout' }), /download_busy/)
  gate.resolve()
  await importing
})

test('importPDF and reprocess forward ocrModel through Workspace and Library to Parse', async (t) => {
  const { q, root, file, parse } = fixture(t)
  const seen = []
  const lib = new Library(q, root, async (pdfPath, runDir, ocr, ocrModel) => {
    seen.push({ ocr, ocrModel })
    return parse(pdfPath, runDir, ocr, ocrModel)
  })
  const c = new Connections(q, 'profile', async () => {
    throw Error('missing')
  })
  const app = new Workspace(
    q,
    lib,
    c,
    new Engine(q, lib, async () => {
      throw Error('unused')
    }),
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const { id: projectId } = await app.call('createProject', { name: 'OCR Passthrough' })
  const src = await app.call('importPDF', { projectId, path: file, ocr: true, ocrModel: 'granite_docling_v2_2b' })
  await app.call('reprocess', { id: src.id, ocr: true })
  assert.deepEqual(seen, [
    { ocr: true, ocrModel: 'granite_docling_v2_2b' },
    { ocr: true, ocrModel: 'surya' },
  ])
})

test(
  'prepareExit and drain succeed cleanly when verifyWeights is in progress',
  { skip: process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform) },
  async (t) => {
    const modelDir = mkdtempSync(join(tmpdir(), 'free-ws-drain-verify-'))
    t.after(() => rmSync(modelDir, { recursive: true, force: true }))
    const spec = {
      format: 'free-cuda-1',
      target: process.platform === 'win32' ? 'win-amd64-cpython-313' : 'linux-x86_64-cpython-313',
      repo: 'example/component',
      revision: 'f'.repeat(40),
      tree: 'a'.repeat(64),
      lock: 'b'.repeat(64),
      sha256: 'c'.repeat(64),
      name: 'runtime.zip',
      size: 10,
      expanded: 20,
    }
    mkdirSync(join(modelDir, spec.revision, 'example--component', spec.tree), { recursive: true })
    const started = Promise.withResolvers()
    const preparation = new Preparation(
      modelDir,
      async () => {},
      JSON.stringify(spec),
      async () => {},
      (_folder, _spec, signal) => {
        started.resolve()
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
        })
      },
    )
    const { call } = start(t, undefined, preparation)
    const verifying = call('verifyWeights', { kind: 'cuda' })
    await started.promise
    assert.equal(await call('prepareExit'), true)
    await call('drain')
    assert.deepEqual(await verifying, { kind: 'cuda', valid: false })
  },
)

test('codexAuthStatus, codexLoginStart, codexLoginCancel, codexLogout RPCs validate params and dispose on drain', async (t) => {
  const fallback = start(t)
  assert.deepEqual(await fallback.call('codexAuthStatus'), { state: 'not_installed' })
  await assert.rejects(fallback.call('codexLoginStart'), /provider_unavailable/)
  assert.deepEqual(await fallback.call('codexLoginCancel'), { cancelled: true })
  assert.deepEqual(await fallback.call('codexLogout'), { state: 'unauthenticated' })

  let disposed = false
  let state: 'unauthenticated' | 'pending' | 'authenticated' = 'unauthenticated'
  const codexAuth: CodexAuthController = {
    async status() {
      return state === 'pending'
        ? { state: 'pending', loginId: 'l1', authUrl: 'https://auth.openai.com/oauth/authorize?state=fake' }
        : { state }
    },
    async startLogin() {
      state = 'pending'
      return { loginId: 'l1', authUrl: 'https://auth.openai.com/oauth/authorize?state=fake' }
    },
    async cancelLogin() {
      state = 'unauthenticated'
      return { cancelled: true }
    },
    async logout() {
      state = 'unauthenticated'
      return { state: 'unauthenticated' }
    },
    async dispose() {
      disposed = true
      state = 'unauthenticated'
    },
  }

  const { call } = start(t, undefined, undefined, { codexAuth })
  for (const method of ['codexAuthStatus', 'codexLoginStart', 'codexLoginCancel', 'codexLogout']) {
    await assert.rejects(call(method, { extra: 1 }))
  }

  assert.deepEqual(await call('codexAuthStatus'), { state: 'unauthenticated' })
  assert.deepEqual(await call('codexLoginStart'), {
    loginId: 'l1',
    authUrl: 'https://auth.openai.com/oauth/authorize?state=fake',
  })
  assert.equal((await call('codexAuthStatus')).state, 'pending')
  assert.deepEqual(await call('codexLoginCancel'), { cancelled: true })
  assert.deepEqual(await call('codexAuthStatus'), { state: 'unauthenticated' })

  await call('codexLoginStart')
  state = 'authenticated'
  assert.deepEqual(await call('codexAuthStatus'), { state: 'authenticated' })
  assert.deepEqual(await call('codexLogout'), { state: 'unauthenticated' })

  await call('prepareExit')
  await call('drain')
  assert.equal(disposed, true)
})

function makeMinimalXlsx(sheetName = 'Sheet1', headers: string[] = ['Title', 'Year']): string {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`
  const cells = headers
    .map((h, i) => `<c r="${String.fromCharCode(65 + i)}1" t="inlineStr"><is><t>${h}</t></is></c>`)
    .join('')
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1">${cells}</row></sheetData>
</worksheet>`
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(rels),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  })
  return Buffer.from(bytes).toString('base64')
}

test('multi-template CRUD, revision conflict, rename, and delete extraction guard', async (t) => {
  const { call, projectId, schemaId, extractionSchemaId, request, engine } = await project(t)
  const second = await call('initializeSchemaRevision', {
    projectId,
    name: 'Secondary Template',
    origin: 'suggestion',
    summary: 'Suggested template',
    sourceCoverage: { complete: true },
    definition: { ...definition, recordScope: 'records' },
  })
  assert.notEqual(second.extractionSchemaId, extractionSchemaId)
  // Idempotent initialize for existing extractionSchemaId returns latest
  const idem = await call('initializeSchemaRevision', {
    projectId,
    extractionSchemaId: second.extractionSchemaId,
    definition,
  })
  assert.equal(idem.id, second.id)

  const list = await call('listExtractionSchemas', { projectId })
  assert.equal(list.length, 2)
  const renamed = await call('renameExtractionSchema', {
    extractionSchemaId: second.extractionSchemaId,
    name: 'Renamed Secondary',
  })
  assert.equal(renamed.name, 'Renamed Secondary')

  const rev2 = await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId: second.extractionSchemaId,
    baseRevisionId: second.id,
    origin: 'researcher-edit',
    summary: 'Edited fields',
    definition: {
      recordScope: 'records',
      recordDescription: 'Entries',
      schemaNodes: [
        { id: 'f1', type: 'string', name: 'code' },
        { id: 'f2', type: 'integer', name: 'year' },
      ],
    },
  })
  assert.equal(rev2.revisionNumber, 2)
  // Stale baseRevisionId rejects with revision_conflict
  await assert.rejects(
    call('appendSchemaRevision', {
      projectId,
      extractionSchemaId: second.extractionSchemaId,
      baseRevisionId: second.id,
      definition,
    }),
    /revision_conflict/,
  )

  const revisions = await call('listSchemaRevisions', { extractionSchemaId: second.extractionSchemaId })
  assert.deepEqual(
    revisions.map((r) => r.revisionNumber),
    [2, 1],
  )
  const fetched = await call('getSchemaRevision', { schemaRevisionId: rev2.id })
  assert.equal(fetched.id, rev2.id)
  assert.equal(fetched.schemaNodes.length, 2)

  // Unreferenced template can be deleted
  await call('deleteExtractionSchema', { extractionSchemaId: second.extractionSchemaId })
  assert.equal((await call('listExtractionSchemas', { projectId })).length, 1)

  // Template with an extraction cannot be deleted
  await call('admit', { ...request, schemaId, mode: 'single' })
  await engine.idle()
  await assert.rejects(
    call('deleteExtractionSchema', { extractionSchemaId }),
    /extraction_schema_has_extractions/,
  )
})

test('project chat CRUD IPCs (list, idempotent append, updateProposalStatus, remove, clear)', async (t) => {
  const { call, projectId } = await project(t)
  assert.deepEqual(await call('listProjectChat', { projectId }), [])

  const msgId = randomUUID()
  const first = await call('appendProjectChat', {
    projectId,
    id: msgId,
    entry: { kind: 'message', role: 'user', text: 'Hello' },
  })
  const dup = await call('appendProjectChat', {
    projectId,
    id: msgId,
    entry: { kind: 'message', role: 'user', text: 'Hello' },
  })
  assert.equal(dup.id, first.id)

  const instrId = randomUUID()
  await call('appendProjectChat', {
    projectId,
    id: instrId,
    entry: { kind: 'instruction', text: 'Capture dates as ISO' },
  })

  const proposal = await call('appendProjectChat', {
    projectId,
    entry: { kind: 'proposal', status: 'pending', summary: 'Add date field' },
  })
  const updated = await call('updateProjectChatProposal', {
    projectId,
    entryId: proposal.id,
    status: 'accepted',
  })
  assert.equal(updated.entry.kind, 'proposal')
  assert.equal(updated.entry.status, 'accepted')

  const entries = await call('listProjectChat', { projectId })
  assert.equal(entries.length, 3)
  assert.equal(entries[0].id, msgId)
  assert.equal(entries[1].id, instrId)
  assert.equal(entries[2].entry.status, 'accepted')

  // removeProjectChatEntry deletes only instructions (ADR 0028), is idempotent, and rejects non-instructions or extra keys
  assert.equal(await call('removeProjectChatEntry', { projectId, entryId: instrId }), true)
  assert.equal(await call('removeProjectChatEntry', { projectId, entryId: instrId }), false)
  await assert.rejects(
    call('removeProjectChatEntry', { projectId, entryId: msgId }),
    /invalid_request/,
  )
  await assert.rejects(
    call('removeProjectChatEntry', { projectId, entryId: proposal.id }),
    /invalid_request/,
  )
  assert.deepEqual(
    (await call('listProjectChat', { projectId })).map((e) => e.id),
    [msgId, proposal.id],
  )
  await assert.rejects(
    call('removeProjectChatEntry', { projectId: randomUUID(), entryId: instrId }),
    /unknown_project/,
  )
  await assert.rejects(
    call('removeProjectChatEntry', { projectId, entryId: instrId, extra: true }),
  )

  await call('clearProjectChat', { projectId })
  assert.deepEqual(await call('listProjectChat', { projectId }), [])
  await assert.rejects(call('clearProjectChat', { projectId: randomUUID() }), /unknown_project/)
})

test('JobSummary.reviewed tracks finalization, post-finalization edits, and re-finalization', async (t) => {
  const { q, call, projectId, target } = await project(t)
  const { inputs, snapshot, answers } = reading()
  inputs.projectId = projectId
  inputs.mode = 'single'
  inputs.target = target
  const { id } = q.admit('review-state', inputs)
  q.publish(q.claim(), 1, { snapshot, answers }, true)
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === id)?.reviewed, false)

  let page = await call('review', { id })
  for (const val of page.values) {
    page = await call('decide', {
      id,
      version: page.version,
      revision: page.revision,
      valueId: val.id,
      decision: { action: 'APPROVED' },
    })
  }
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === id)?.reviewed, false)
  await call('finalize', { id, version: page.version, revision: page.revision })
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === id)?.reviewed, true)

  // A newer correction supersedes the earlier finalization until re-finalized
  page = await call('decide', {
    id,
    version: page.version,
    revision: page.revision,
    valueId: page.values.at(-1).id,
    decision: { action: 'EDITED', value: 1892 },
  })
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === id)?.reviewed, false)
  await call('finalize', { id, version: page.version, revision: page.revision })
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === id)?.reviewed, true)
})

test('Desktop reopens a template edit across readings and PDFs, using the same workflow ID for Discard', async t => {
  const calls = []
  const { call, id, q, projectId, schemaId, extractionSchemaId, lib, c, engine, reviews, root } = await project(t, {
    send: async (_config, req) => {
      calls.push(req.stage)
      return { text: JSON.stringify({ template: { _description: 'Article', title: 'string', year: 'integer' } }),
        inputTokens: 10, outputTokens: 10 }
    },
  })
  const { desktopSchemaChatTransport } = await import('../ui/desktopChat.ts')
  const transport = (invoke, sourceRevisionId = id) => desktopSchemaChatTransport({
    projectId, recoverySourceRevisionId: sourceRevisionId, getCurrentSchema: () => definition, hasExtraction: () => false, invoke,
  })
  const scope = { projectContextId: projectId, extractionSchemaId }
  const context = { ...scope, schemaRevisionId: schemaId, sourceRepresentationRevisionId: id }
  const edit = (operationId: string) => transport(call).edit(context, 'Add year', new AbortController().signal,
    operationId, [{ role: 'user', text: 'Do not persist this context' }], null, true, null)
  const operationId = randomUUID()
  const response = await edit(operationId)
  assert.equal(response.status, 'proposed')
  const restarted = new Workspace(q, lib, c, engine, reviews, assert.fail, render, assert.fail)
  const reopened = transport((method, params) => restarted.call(method, params))
  assert.equal(reopened.disableRecovery, false)
  const operations = reopened.modelOperations!
  const [op] = await operations.list(scope)
  assert.equal(op.kind, 'proposal')
  assert.equal(op.workflowId, 'edit:' + operationId)
  assert.equal(op.baseSchemaRevisionId, schemaId)
  assert.equal(op.status, 'SUCCEEDED')
  assert.equal(op.instruction, 'Add year')
  assert.deepEqual(op.response, response)
  assert.doesNotMatch(JSON.stringify(q.db.prepare('SELECT * FROM schema_operation').all()), /Do not persist|private-secret/)
  assert.deepEqual(await operations.list({ ...scope, extractionSchemaId: randomUUID() }), [])
  assert.deepEqual(await operations.list({ ...scope, projectContextId: randomUUID() }), [])
  await assert.rejects(call('listModelOperations', { projectId: randomUUID(), sourceRevisionId: id, extractionSchemaId }), /invalid_source/)
  await assert.rejects(call('deleteModelOperation', { projectId: randomUUID(), sourceRevisionId: id, workflowId: op.workflowId }), /invalid_source/)
  const reread = await lib.reprocess(id, false)
  assert.deepEqual(await transport(call, reread.id).modelOperations!.list(scope), [op])
  const file = join(root, '..', 'second.pdf')
  writeFileSync(file, '%PDF-1.6\nsecond synthetic document\n%%EOF')
  const other = await call('importPDF', { projectId, path: file, ocr: false })
  const fromOther = transport(call, other.id).modelOperations!
  assert.deepEqual(await fromOther.list(scope), [op])
  assert.equal(q.db.prepare('SELECT sourceRevisionId FROM schema_operation WHERE id=?').get(operationId).sourceRevisionId, id)
  await operations.remove('suggestion:' + operationId)
  assert.equal((await operations.list(scope)).length, 1)
  await fromOther.remove(op.workflowId)
  assert.deepEqual(await operations.list(scope), [])
  await operations.remove(op.workflowId)
  assert.deepEqual(await operations.list(scope), [])
  assert.equal(calls.length, 1, 'recovery does not contact the model')
  await edit(randomUUID())
  await call('clearProjectChat', { projectId })
  assert.deepEqual(await operations.list(scope), [])
  await edit(randomUUID())
  await call('appendSchemaRevision', {
    projectId, extractionSchemaId, baseRevisionId: schemaId, expectedRevisionNumber: 1,
    origin: 'researcher-edit', summary: 'Manual change', definition: { ...definition, recordDescription: 'Research' },
  })
  assert.deepEqual(await operations.list(scope), [])
})

test('Discard across two PDFs only retires the selected and older proposals for the same base', async t => {
  const { call, id, projectId, schemaId, extractionSchemaId, root } = await project(t, {
    send: async () => ({ text: JSON.stringify({ template: { _description: 'Article', title: 'string', year: 'integer' } }),
      inputTokens: 10, outputTokens: 10 }),
  })
  const path = join(root, '..', 'other.pdf')
  writeFileSync(path, '%PDF-1.6\nsecond synthetic document\n%%EOF')
  const { id: other } = await call('importPDF', { projectId, path, ocr: false })
  const scope = { projectId, sourceRevisionId: other }
  const edit = async (activeSourceRevisionId: string) => {
    const operationId = randomUUID()
    await call('editSchema', {
      projectId, activeSourceRevisionId, instruction: 'Add year', currentSchema: definition, baseRevisionId: schemaId,
      operationId, direct: true,
    })
    return 'edit:' + operationId
  }
  const list = async () => (await call('listModelOperations', { ...scope, extractionSchemaId })).operations.map(op => op.workflowId)
  const older = await edit(other)
  const chosen = await edit(id)
  const newer = await edit(other)
  assert.deepEqual(await list(), [newer, chosen, older])
  await call('deleteModelOperation', { ...scope, workflowId: chosen })
  assert.deepEqual(await list(), [newer])
})

test('recovered generation keeps notes, coverage and scope through v9 upgrade, backup and restore, without a model', async t => {
  const { backup, restore, validate, migrate, CURRENT_VERSION } = await import('../src/archive.ts')
  const { DatabaseSync } = await import('node:sqlite')
  const { dirname } = await import('node:path')
  const { SchemaOperations } = await import('../src/schema-operations.ts')
  const { Queue } = await import('../src/queue.ts')
  const { call, q, projectId, id, root } = await project(t, {
    send: async () => ({ text: JSON.stringify({
      template: { _description: 'Catalog entries', title: 'string' },
      fieldDescriptions: [{ path: ['title'], description: 'Main heading' }],
    }), inputTokens: 10, outputTokens: 10 }),
  })
  restorePreV11Index(q.db)
  q.db.exec('DROP TRIGGER retire_schema_operations; DROP TABLE schema_operation; PRAGMA user_version=9')
  migrate(q.db)
  assert.equal(q.db.prepare('PRAGMA user_version').get().user_version, CURRENT_VERSION)
  const operationId = randomUUID()
  const scope = { projectId, sourceRevisionId: id, extractionSchemaId: null }
  const generated = await call('generateSchema', {
    projectId, sourceRevisionIds: [id], operationId, recordScope: 'document', instructions: 'One title',
  })
  const copy = join(dirname(root), 'copy'), out = join(dirname(root), 'restored')
  backup(q.db, root, copy)
  restore(copy, out)
  const db = new DatabaseSync(join(out, 'archive.sqlite'))
  try {
    migrate(db)
    // A shutdown between the request and its response must not enqueue new inference on restart.
    db.prepare(`INSERT INTO schema_operation(id, projectId, sourceRevisionId, kind, createdAt)
      VALUES(?, ?, ?, 'generation', ?)`).run(randomUUID(), projectId, id, new Date().toISOString())
    const store = new SchemaOperations(new Queue(db), assert.fail)
    const { operations } = store.list(scope)
    assert.equal(operations.length, 1)
    const [op] = operations
    assert.equal(op.workflowId, 'suggestion:' + operationId)
    assert.equal(op.baseSchemaRevisionId, null)
    assert.equal(op.recordScope, 'document')
    assert.deepEqual(op.sourceCoverage, { complete: true })
    assert.deepEqual(op.fieldDescriptions, [{ path: ['title'], description: 'Main heading' }])
    assert.equal(op.template.title, 'string')
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM schema_operation').all()), /target|One title|private-secret/)
    db.prepare("UPDATE schema_operation SET result='{}'").run()
    assert.throws(() => validate(db, out), /invalid_archive/)
  } finally {
    db.close()
  }
  await call('initializeSchemaRevision', {
    projectId, origin: 'suggestion', summary: 'First template', name: 'Generated', definition: generated.definition,
  })
  assert.deepEqual((await call('listModelOperations', scope)).operations, [])
})

test('Discard and a late Stop distinguish proposals from note rewrites on the same base', async t => {
  const { call, id, q, projectId, schemaId, extractionSchemaId } = await project(t, {
    send: async () => ({
      text: JSON.stringify({ template: { _description: 'Article', title: 'string', year: 'integer' } }),
      inputTokens: 10, outputTokens: 10,
    }),
  })
  const { desktopSchemaChatTransport } = await import('../ui/desktopChat.ts')
  const transport = desktopSchemaChatTransport({
    projectId, recoverySourceRevisionId: id, getCurrentSchema: () => definition, hasExtraction: () => false, invoke: call,
  })
  const scope = { projectContextId: projectId, extractionSchemaId }
  const context = { ...scope, schemaRevisionId: schemaId, sourceRepresentationRevisionId: id }
  const edit = async () => {
    const op = randomUUID()
    const result = await transport.edit(context, 'Add year', new AbortController().signal, op, [], null, true, null)
    assert.equal(result.status, 'proposed')
    return 'edit:' + op
  }
  const generate = async () => {
    const operationId = randomUUID()
    await call('generateSchema', { projectId, sourceRevisionIds: [id], operationId, extractionSchemaId, baseRevisionId: schemaId })
    return 'suggestion:' + operationId
  }
  const { list, remove } = transport.modelOperations!
  const ids = async () => (await list(scope)).map(item => item.workflowId)
  const p1 = await edit(), g1 = await generate(), p2 = await edit(), g2 = await generate(), p3 = await edit()
  q.db.prepare('UPDATE schema_operation SET createdAt=? WHERE id=?').run('2020-01-01T00:00:00.000Z', p3.slice(5))
  assert.deepEqual(await ids(), [p3, g2, p2, g1, p1])
  await remove(g2)
  await remove(p3, { stopOnly: true })
  await assert.rejects(remove(g2, { discardNoteRewritesFor: randomUUID() }), /invalid_request/)
  await assert.rejects(remove(p2, { discardNoteRewritesFor: schemaId }), /invalid_request/)
  assert.deepEqual(await ids(), [p3, g2, p2, g1, p1])
  await remove(p2)
  assert.deepEqual(await ids(), [p3, g2, g1])
  await remove(g2, { discardNoteRewritesFor: schemaId })
  assert.deepEqual(await ids(), [p3, g1])
  await remove(p3)
  assert.deepEqual(await ids(), [g1])
})

for (const stop of ['cancelOperation', 'deleteModelOperation']) test(`${stop} retires a running generation even before a late provider response`, async t => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const { call, projectId, id, lib } = await project(t, {
    send: async () => {
      entered.resolve()
      await finish.promise
      return { text: JSON.stringify({ template: { title: 'string' } }), inputTokens: 1, outputTokens: 1 }
    },
  })
  const operationId = randomUUID()
  const scope = { projectId, sourceRevisionId: (await lib.reprocess(id, false)).id }
  const list = async () => (await call('listModelOperations', { ...scope, extractionSchemaId: null })).operations
  const stopped = assert.rejects(call('generateSchema', {
    projectId, sourceRevisionIds: [id], operationId,
  }), /cancelled/)
  await entered.promise
  const [pending] = await list()
  assert.equal(pending.status, 'RUNNING')
  assert.equal(pending.instruction, 'Generate template')
  await assert.rejects(call('clearProjectChat', { projectId }), /project_busy/)
  assert.deepEqual(await list(), [pending])
  try {
    if (stop === 'cancelOperation') await call(stop, { operationId })
    else await call(stop, { ...scope, workflowId: 'suggestion:' + operationId })
    assert.deepEqual(await list(), [])
    await call('clearProjectChat', { projectId })
  } finally {
    finish.resolve()
    await stopped
  }
  assert.deepEqual(await list(), [])
})

test('recovery records neither a mismatched template nor a secret in a provider proposal', async t => {
  const { call, projectId, id, schemaId, q } = await project(t, {
    send: async () => ({
      text: JSON.stringify({ template: { _description: 'Article', title: 'string', [key]: 'string' } }),
      inputTokens: 1, outputTokens: 1,
    }),
  })
  const edit = currentSchema => call('editSchema', {
    projectId, activeSourceRevisionId: id, instruction: 'Add a field', currentSchema, baseRevisionId: schemaId,
    operationId: randomUUID(), direct: true,
  })
  await assert.rejects(edit({ ...definition, recordDescription: 'Other' }), /unknown_schema/)
  await assert.rejects(edit(definition), /secret_in_message|invalid_model_output/)
  assert.equal(q.db.prepare('SELECT count(*) n FROM schema_operation').get().n, 0)
})

test('PDF-grounded generateSchema (0 instructions + Assistant routing), schemaChat, editSchema, and proposeCorrections', async (t) => {
  const seenStages: Array<{ stage: string; model: string; user: string }> = []
  const replies: string[] = []
  const fakeSend: typeof complete = async (config, req) => {
    seenStages.push({ stage: req.stage, model: config.id, user: req.user })
    const next = replies.shift()
    if (!next) throw Error('provider_unavailable')
    return { text: next, inputTokens: 10, outputTokens: 10 }
  }
  const { call, q, projectId, id: sourceId, file, target } = await project(t, { send: fakeSend })
  // A model that was assigned only to extraction cannot receive questions or template edits.
  await call('assign', { chat: null, schema: null, extract: target.id })
  const st = await call('state', { projectId })
  assert.deepEqual(st.effectiveRoles, { chat: null, schema: null, extract: target.id })
  await assert.rejects(call('schemaChat', { projectId, message: 'What is on page 1?', operationId: randomUUID() }), /connection_missing/)
  assert.equal(seenStages.length, 0)
  await call('assign', { chat: target.id, schema: null, extract: target.id })
  assert.deepEqual((await call('state', { projectId })).effectiveRoles, { chat: target.id, schema: target.id, extract: target.id })
  assert.equal(st.roles.chat, undefined)
  assert.equal(st.roles.schema, undefined)

  // 1. generateSchema with 0 instructions reads PDF markdown and returns SavedSchemaDefinition
  replies.push(
    JSON.stringify({
      template: { _description: 'Catalog entries', title: 'string', year: 'integer' },
      fieldDescriptions: [{ path: ['title'], description: 'Main heading' }],
    }),
  )
  const generated = await call('generateSchema', {
    projectId,
    sourceRevisionIds: [sourceId],
    operationId: randomUUID(),
  })
  assert.equal(generated.target.id, target.id)
  assert.equal(generated.sourceCoverage.complete, true)
  assert.deepEqual(
    generated.definition.schemaNodes.map((n) => n.name),
    ['title', 'year'],
  )
  assert.match(seenStages[0].user, /Text · 1/)
  // Cross-project source rejected with invalid_source
  const { id: otherProj } = await call('createProject', { name: 'Other' })
  const { id: otherSource } = await call('importPDF', { projectId: otherProj, path: file, ocr: false })
  await assert.rejects(
    call('generateSchema', { projectId, sourceRevisionIds: [otherSource], operationId: randomUUID() }),
    /invalid_source/,
  )

  // 2. schemaChat with offer/where/currentSchema/hasExtraction routes question grounded in PDF
  replies.push(
    JSON.stringify({ intent: 'question', focus: null }),
    JSON.stringify({ answer: 'Page 1 shows Text · 1.' }),
  )
  const chatReply = await call('schemaChat', {
    projectId,
    message: 'What is on page 1?',
    history: [],
    activeSourceRevisionId: sourceId,
    currentSchema: generated.definition,
    hasExtraction: false,
    offer: 'Run extraction',
    where: { view: 'chat', results: false },
    operationId: randomUUID(),
  })
  assert.deepEqual(chatReply, { kind: 'answer', answer: 'Page 1 shows Text · 1.' })

  // 3. editSchema with direct: true, offer, where returns diffable edit proposal
  replies.push(
    JSON.stringify({
      template: { _description: 'Catalog entries', title: 'string', year: 'integer', author: 'string' },
      fieldDescriptions: [{ path: ['author'], description: 'Author name' }],
    }),
  )
  const editReply = await call('editSchema', {
    projectId,
    instruction: 'Add author field',
    currentSchema: generated.definition,
    history: [],
    activeSourceRevisionId: sourceId,
    offer: 'Add a field',
    where: { view: 'template', results: false },
    direct: true,
    operationId: randomUUID(),
  })
  assert.equal(editReply.status, 'proposed')
  assert.ok(editReply.additions.some((c) => c.path.includes('author')))

  // 4. proposeCorrections loads Reviews + Library markdown and proposes typed correction
  const { inputs, snapshot, answers } = reading()
  inputs.projectId = projectId
  inputs.sourceRevisionId = sourceId
  const { id: extractionId } = q.admit('corr-test', inputs)
  q.publish(q.claim(), 1, { snapshot, answers }, true)
  replies.push(
    JSON.stringify({
      items: [
        {
          about: 'Fix year to 1892',
          value: 'v4',
          field: 'year',
          scope: 'value',
          remove: false,
          desired: 1892,
          from: 'message',
          quote: null,
          template: null,
        },
      ],
      reply: 'Updated the year to 1892.',
    }),
  )
  const proposal = await call('proposeCorrections', {
    projectId,
    extractionId,
    snapshotVersion: 1,
    instruction: 'Change the second entry year to 1892',
    history: [],
    view: 'results',
    operationId: randomUUID(),
  })
  assert.equal(proposal.extractionId, extractionId)
  assert.equal(proposal.snapshotVersion, 1)
  assert.equal(proposal.corrections.length, 1)
  assert.equal(proposal.corrections[0].action, 'EDITED')
  assert.equal(proposal.corrections[0].value, 1892)
  // Cross-project or unknown extraction rejected with unknown_extraction
  await assert.rejects(
    call('proposeCorrections', {
      projectId: otherProj,
      extractionId,
      instruction: 'Fix year',
      operationId: randomUUID(),
    }),
    /unknown_extraction/,
  )
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId: randomUUID(),
      instruction: 'Fix year',
      operationId: randomUUID(),
    }),
    /unknown_extraction/,
  )
})

test('previewSchemaImport reads valid xlsx workbooks and surfaces schema_import_failed on invalid input', async (t) => {
  const { call } = start(t)
  const base64 = makeMinimalXlsx('Codebook', ['Record ID', 'Publication Year'])
  const sheets = await call('previewSchemaImport', {
    filename: 'codebook.xlsx',
    base64,
    worksheet: null,
    headerRow: 1,
  })
  assert.deepEqual(sheets, { worksheets: ['Codebook'], columns: [] })

  const preview = await call('previewSchemaImport', {
    filename: 'codebook.xlsx',
    base64,
    worksheet: 'Codebook',
    headerRow: 1,
  })
  assert.deepEqual(preview.worksheets, ['Codebook'])
  assert.deepEqual(
    preview.columns.map((c) => c.name),
    ['Record ID', 'Publication Year'],
  )

  await assert.rejects(
    call('previewSchemaImport', {
      filename: 'codebook.xls',
      base64,
      worksheet: null,
      headerRow: 1,
    }),
    /schema_import_failed/,
  )
  await assert.rejects(
    call('previewSchemaImport', {
      filename: 'bad.xlsx',
      base64: Buffer.from('not-a-zip').toString('base64'),
      worksheet: null,
      headerRow: 1,
    }),
    /schema_import_failed/,
  )
})

for (const method of ['schemaChat', 'editSchema', 'proposeCorrections'] as const) {
  test(`Clear protects a project with an in-flight ${method}, including calls without recovery rows`, async t => {
    const entered = Promise.withResolvers<void>()
    const { call, id, q, projectId } = await project(t, {
      send: async (_config, _request, signal) => {
        entered.resolve()
        return new Promise((_resolve, reject) => {
          if (signal?.aborted) return reject(Error('cancelled'))
          signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
        })
      },
    })
    const other = await call('createProject', { name: 'Other' })
    const operationId = randomUUID()
    const { inputs, snapshot, answers } = reading()
    inputs.projectId = projectId
    inputs.sourceRevisionId = id
    const { id: extractionId } = q.admit('reply', inputs)
    q.publish(q.claim(), 1, { snapshot, answers }, true)
    const details = method === 'schemaChat' ? { message: 'What is the title?', activeSourceRevisionId: id }
      : method === 'editSchema' ? { currentSchema: definition, instruction: 'Add year', direct: true }
      : { extractionId, instruction: 'Fix the year', snapshotVersion: 1 }
    const task = call(method, { projectId, operationId, ...details })
    const stopped = assert.rejects(task, /cancelled/)
    try {
      await Promise.race([entered.promise, task])
      assert.equal(q.db.prepare('SELECT count(*) n FROM schema_operation').get().n, 0)
      await call('clearProjectChat', { projectId: other.id })
      await assert.rejects(call('clearProjectChat', { projectId }), /project_busy/)
    } finally {
      await call('cancelOperation', { operationId })
      await stopped
    }
    await call('clearProjectChat', { projectId })
  })
}

test('a PDF waiting for deletion refuses new calls while other PDFs can still use the model', async t => {
  let calls = 0
  const { call, id, q, projectId, root } = await project(t, {
    send: async () => {
      calls++
      return { text: JSON.stringify({ template: { _description: 'Article', title: 'string' } }), inputTokens: 1, outputTokens: 1 }
    },
  })
  const { documentId } = q.db.prepare('SELECT documentId FROM source_revision WHERE id=?').get(id)
  const path = join(root, '..', 'next.pdf')
  writeFileSync(path, '%PDF-1.6\nnext synthetic document\n%%EOF')
  const { id: other } = await call('importPDF', { projectId, path, ocr: false })
  const generate = (sourceRevisionId: string) =>
    call('generateSchema', { projectId, operationId: randomUUID(), sourceRevisionIds: [sourceRevisionId] })
  await q.duringDocumentDeletion(documentId, async () => {
    await assert.rejects(generate(id), /document_busy/)
    assert.equal(calls, 0)
    await generate(other)
    assert.equal(calls, 1)
  })
})

for (const deletion of ['document', 'document before file cleanup fails', 'project before file cleanup fails']) {
  test(`deleting a ${deletion} refuses a late answer from a provider ignoring Stop`, async t => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let active: AbortSignal | undefined
    const { call, q, projectId, id, lib } = await project(t, {
      send: async (_config, _request, signal) => {
        active = signal
        entered.resolve()
        await finish.promise
        return { text: JSON.stringify({ intent: 'instruction', focus: null }), inputTokens: 1, outputTokens: 1 }
      },
    })
    const { documentId: sourceDocumentId } = q.db.prepare('SELECT documentId FROM source_revision WHERE id=?').get(id)
    const task = call('schemaChat', { projectId, operationId: randomUUID(), activeSourceRevisionId: id, message: 'Keep titles' })
    const outcome = task.then(() => 'replied', error => error.message)
    try {
      await Promise.race([entered.promise, task])
      const remove = () => deletion.startsWith('project')
        ? call('deleteProject', { id: projectId })
        : call('deleteSourceDocument', { projectId, sourceDocumentId })
      if (deletion === 'document') await remove()
      else {
        t.mock.method(lib, 'collect', () => { throw Error('cleanup failed') })
        await assert.rejects(remove(), /cleanup failed/)
      }
      assert.equal(q.db.prepare('SELECT 1 FROM document WHERE id=?').get(sourceDocumentId), undefined)
      assert.equal(active?.aborted, true)
      if (!deletion.startsWith('project')) await call('clearProjectChat', { projectId })
    } finally { finish.resolve() }
    assert.equal(await outcome, 'cancelled')
  })
}

test('cancelOperation aborts in-flight assistant op and drain aborts activeOps without save_failed', async (t) => {
  let entered = Promise.withResolvers<void>()
  const fakeSend: typeof complete = async (_config, _req, signal) => {
    entered.resolve()
    return await new Promise((_resolve, reject) => {
      if (signal?.aborted) return reject(Error('cancelled'))
      signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
    })
  }
  const { call, projectId, id: sourceId } = await project(t, { send: fakeSend })

  // 1. Explicit cancelOperation aborts active op
  const op1 = randomUUID()
  const genPromise = call('generateSchema', {
    projectId,
    sourceRevisionIds: [sourceId],
    operationId: op1,
  })
  await entered.promise
  assert.equal((await call('state', { projectId })).active, true)
  await call('cancelOperation', { operationId: op1 })
  await assert.rejects(genPromise, /cancelled/)
  // Idempotent on already-finished operationId
  assert.equal(await call('cancelOperation', { operationId: op1 }), null)
  assert.equal((await call('state', { projectId })).active, false)

  // 2. drain aborts in-flight op cleanly without throwing save_failed
  entered = Promise.withResolvers<void>()
  const op2 = randomUUID()
  const chatPromise = call('schemaChat', {
    projectId,
    message: 'Check this PDF',
    history: [],
    operationId: op2,
  })
  await entered.promise
  assert.equal(await call('prepareExit'), true)
  assert.equal(await call('drain'), null)
  await assert.rejects(chatPromise, /cancelled/)
})

test('listModels supports HTTP discovery, saved connectionId with baseUrl guard, and Codex models', async (t) => {
  const seenHttp: Array<{ providerId: string; baseUrl?: string; apiKey?: string }> = []
  const { call } = start(t, undefined, undefined, {
    httpModels: async (input) => {
      seenHttp.push(input)
      return [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }]
    },
    codexModels: async () => ({
      status: 'ready',
      models: [{ id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true }],
    }),
  })

  const direct = await call('listModels', {
    providerId: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
  })
  assert.deepEqual(direct, [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }])
  assert.deepEqual(seenHttp[0], { providerId: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: undefined })

  const saved = await call('addConnection', {
    provider: 'openai-compatible',
    model: 'gpt-4o',
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: key,
  })
  const fromSaved = await call('listModels', {
    providerId: 'openai-compatible',
    connectionId: saved.id,
  })
  assert.deepEqual(fromSaved, [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }])
  assert.deepEqual(seenHttp[1], { providerId: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: key })

  // Never send a saved connection's API key to a different baseUrl
  await assert.rejects(
    call('listModels', {
      providerId: 'openai-compatible',
      connectionId: saved.id,
      baseUrl: 'http://127.0.0.1:9999/v1',
    }),
    /connection_changed/,
  )

  const codex = await call('listModels', { providerId: 'codex-cli' })
  assert.deepEqual(codex, [{ id: 'gpt-5.4' }])
})

test('secret_in_message defense-in-depth blocks persisting session and loaded remembered secrets in project_chat without extra keychain reads', async (t) => {
  const secretKey = 'sk-remembered-keychain-secret-42'
  let keyringGets = 0
  const store = new Map<string, string>()
  const { q, lib, file } = fixture(t)
  const c = new Connections(q, 'profile', async (service, account) => ({
    async getPassword() {
      keyringGets++
      return store.get(service + ':' + account) ?? null
    },
    async setPassword(value) {
      store.set(service + ':' + account, value)
    },
    async deleteCredential() {
      return store.delete(service + ':' + account)
    },
  }))
  const engine = new Engine(q, lib, async () => {
    throw Error('unused')
  })
  const reviews = new Reviews(q)
  const app = new Workspace(
    q,
    lib,
    c,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => ({ text: '{"intent":"question","focus":null}', inputTokens: 1, outputTokens: 1 }),
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)

  const { id: projectId } = await call('createProject', { name: 'Secret Defense' })
  await call('importPDF', { projectId, path: file, ocr: false })
  const sessionTarget = await call('addConnection', { provider: 'openai', model: 'gpt-4o', apiKey: key })
  const rememberedTarget = await call('addConnection', {
    provider: 'openai',
    model: 'gpt-4o-mini',
    apiKey: secretKey,
    remember: true,
  })
  await call('assign', { chat: sessionTarget.id, schema: rememberedTarget.id, extract: sessionTarget.id })

  const getsBefore = keyringGets
  // Session key rejected by both schemaChat and appendProjectChat with secret_in_message (zero keychain reads).
  await assert.rejects(
    call('schemaChat', { projectId, message: `accidental ${key}`, operationId: randomUUID() }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('appendProjectChat', { projectId, entry: { kind: 'message', role: 'user', text: `accidental ${key}` } }),
    /secret_in_message/,
  )
  // Remembered key observed at add() is also rejected in appendProjectChat without touching keychain.
  await assert.rejects(
    call('appendProjectChat', { projectId, entry: { kind: 'message', role: 'user', text: `leaked ${secretKey}` } }),
    /secret_in_message/,
  )
  assert.equal(keyringGets, getsBefore)
  assert.deepEqual(await call('listProjectChat', { projectId }), [])

  // After forgetting the session connection, its old secret is no longer held in memory.
  await call('forget', { id: sessionTarget.id })
  const saved = await call('appendProjectChat', {
    projectId,
    entry: { kind: 'message', role: 'user', text: 'Normal message after forget' },
  })
  assert.equal(saved.entry.text, 'Normal message after forget')
})

test('post-restart remembered API key cannot leak to separate local Chat provider or SQLite project_chat', async (t) => {
  const rememberedSecret = 'sk-post-restart-remembered-template-99'
  const keyringStore = new Map<string, string>()
  let keyringLocked = false
  const keyringFactory = async (service: string, account: string) => ({
    async getPassword() {
      if (keyringLocked) throw Error('keychain locked')
      return keyringStore.get(service + ':' + account) ?? null
    },
    async setPassword(value: string) {
      keyringStore.set(service + ':' + account, value)
    },
    async deleteCredential() {
      return keyringStore.delete(service + ':' + account)
    },
  })

  const { q, lib, file } = fixture(t)
  // Process 1: save a local unkeyed Chat connection and a remembered remote Template connection.
  const conn1 = new Connections(q, 'profile', keyringFactory)
  const localChat = await conn1.add({
    provider: 'openai-compatible',
    model: 'local-llama',
    baseUrl: 'http://127.0.0.1:11434/v1',
  })
  const remoteTemplate = await conn1.add({
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: rememberedSecret,
    remember: true,
  })
  conn1.assign({ chat: localChat.id, schema: remoteTemplate.id, extract: remoteTemplate.id })
  const proj = lib.create('Restart Secret Guard')
  const src = await lib.importPDF(proj.id, file)

  // Process 2 (simulated restart): brand-new Connections + Workspace with empty in-memory caches.
  const sentCalls: Array<{ model: string; stage: string }> = []
  const conn2 = new Connections(q, 'profile', keyringFactory)
  const app2 = new Workspace(
    q,
    lib,
    conn2,
    new Engine(q, lib, async () => {
      throw Error('unused')
    }),
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (cfg, req) => {
      sentCalls.push({ model: cfg.id, stage: req.stage })
      return { text: '{"intent":"question","focus":null}', inputTokens: 10, outputTokens: 10 }
    },
  )
  const call2 = (m: string, p: Record<string, unknown> = {}) => app2.call(m, p)

  // Accidentally pasting the remembered Template key into Chat, editSchema, generateSchema, or appendProjectChat
  // right after restart MUST be rejected with secret_in_message before any model call or SQLite write!
  await assert.rejects(
    call2('schemaChat', {
      projectId: proj.id,
      message: `Oops pasted ${rememberedSecret}`,
      activeSourceRevisionId: src.id,
      operationId: randomUUID(),
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call2('editSchema', {
      projectId: proj.id,
      instruction: `Look at ${rememberedSecret}`,
      currentSchema: definition,
      activeSourceRevisionId: src.id,
      operationId: randomUUID(),
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call2('generateSchema', {
      projectId: proj.id,
      sourceRevisionIds: [src.id],
      instructions: `Use ${rememberedSecret}`,
      operationId: randomUUID(),
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call2('appendProjectChat', {
      projectId: proj.id,
      entry: { kind: 'message', role: 'user', text: `Persisted ${rememberedSecret}` },
    }),
    /secret_in_message/,
  )
  assert.equal(sentCalls.length, 0)
  assert.deepEqual(await call2('listProjectChat', { projectId: proj.id }), [])

  // If keychain is locked on a fresh restart while an active remembered connection exists,
  // secret screening MUST fail closed with keyring_unavailable (never persisting or leaking to local Chat!).
  keyringLocked = true
  const conn3 = new Connections(q, 'profile', keyringFactory)
  const app3 = new Workspace(
    q,
    lib,
    conn3,
    new Engine(q, lib, async () => {
      throw Error('unused')
    }),
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (cfg, req) => {
      sentCalls.push({ model: cfg.id, stage: req.stage })
      return { text: '{"intent":"question","focus":null}', inputTokens: 10, outputTokens: 10 }
    },
  )
  const call3 = (m: string, p: Record<string, unknown> = {}) => app3.call(m, p)
  await assert.rejects(() => conn3.containsAnySecret('ordinary question'), /keyring_unavailable/)
  await assert.rejects(
    call3('schemaChat', {
      projectId: proj.id,
      message: `Pasted ${rememberedSecret}`,
      activeSourceRevisionId: src.id,
      operationId: randomUUID(),
    }),
    /keyring_unavailable/,
  )
  await assert.rejects(
    call3('appendProjectChat', {
      projectId: proj.id,
      entry: { kind: 'message', role: 'user', text: `Persisted ${rememberedSecret}` },
    }),
    /keyring_unavailable/,
  )
  await assert.rejects(
    call3('initializeSchemaRevision', {
      projectId: proj.id,
      name: 'Locked Keychain Draft',
      definition: {
        recordScope: 'records',
        recordDescription: 'Entries',
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: `Note ${rememberedSecret}` }],
      },
    }),
    /keyring_unavailable/,
  )
  assert.equal(sentCalls.length, 0)
  assert.deepEqual(await call3('listProjectChat', { projectId: proj.id }), [])

  // After unlocking and forgetting the remembered connection, local-only mode works even if keychain locks again.
  keyringLocked = false
  await conn3.forget(remoteTemplate.id)
  keyringLocked = true
  const conn4 = new Connections(q, 'profile', keyringFactory)
  assert.equal(await conn4.containsAnySecret('ordinary question'), false)
})

test('Workspace allows 200-char and 512-char template names and rejects 513-char names', async (t) => {
  const { call, projectId } = await project(t)
  const name200 = 'W'.repeat(200)
  const name512 = 'X'.repeat(512)
  const created = await call('initializeSchemaRevision', {
    projectId,
    name: name200,
    definition,
  })
  assert.equal(
    (await call('listExtractionSchemas', { projectId })).find((s: any) => s.id === created.extractionSchemaId)?.name,
    name200,
  )
  const renamed = await call('renameExtractionSchema', {
    extractionSchemaId: created.extractionSchemaId,
    name: name512,
  })
  assert.equal(renamed.name, name512)
  await assert.rejects(
    call('initializeSchemaRevision', { projectId, name: 'Y'.repeat(513), definition }),
  )
  await assert.rejects(
    call('renameExtractionSchema', { extractionSchemaId: created.extractionSchemaId, name: 'Y'.repeat(513) }),
  )
})

test('Workspace review decisionRevisions and proposeCorrections expectedRevision track PENDING Undo decisions', async (t) => {
  const replies = [
    JSON.stringify({
      items: [
        {
          about: 'Fix year',
          value: 'v4',
          field: 'year',
          scope: 'value',
          remove: false,
          desired: 1895,
          from: 'message',
          quote: null,
          template: null,
        },
      ],
      reply: 'Updated year to 1895.',
    }),
    JSON.stringify({
      items: [
        {
          about: 'Fix year again',
          value: 'v4',
          field: 'year',
          scope: 'value',
          remove: false,
          desired: 1896,
          from: 'message',
          quote: null,
          template: null,
        },
      ],
      reply: 'Updated year to 1896.',
    }),
  ]
  const fakeSend: typeof complete = async () => ({
    text: replies.shift()!,
    inputTokens: 10,
    outputTokens: 10,
  })
  const { q, call, projectId, id: sourceId } = await project(t, { send: fakeSend })
  const { inputs, snapshot, answers } = reading()
  inputs.projectId = projectId
  inputs.sourceRevisionId = sourceId
  const { id: extractionId } = q.admit('undo-check', inputs)
  q.publish(q.claim(), 1, { snapshot, answers }, true)

  let page = await call('review', { id: extractionId })
  const valueId = page.values.at(-1).id
  // Edit at rev 1
  page = await call('decide', {
    id: extractionId,
    version: page.version,
    revision: page.revision,
    valueId,
    decision: { action: 'EDITED', value: 1892 },
  })
  assert.equal(page.decisionRevisions[valueId], 1)

  // Proposal 1 created while rev 1 is active captures expectedRevision = 1
  const propBeforeUndo = await call('proposeCorrections', {
    projectId,
    extractionId,
    snapshotVersion: 1,
    instruction: 'Change year to 1895',
    operationId: randomUUID(),
  })
  assert.equal(propBeforeUndo.corrections[0].expectedRevision, 1)

  // Researcher Undoes (PENDING) at rev 2 -> correction is null, but decisionRevisions[valueId] === 2 (> 1!)
  page = await call('decide', {
    id: extractionId,
    version: page.version,
    revision: page.revision,
    valueId,
    decision: { action: 'PENDING' },
  })
  assert.equal(page.values.at(-1).correction, null)
  assert.equal(page.decisionRevisions[valueId], 2)

  // A new proposal created AFTER the Undo captures expectedRevision = 2 so saving it succeeds without false conflict.
  const propAfterUndo = await call('proposeCorrections', {
    projectId,
    extractionId,
    snapshotVersion: 1,
    instruction: 'Change year to 1896',
    operationId: randomUUID(),
  })
  assert.equal(propAfterUndo.corrections[0].expectedRevision, 2)
})

test('Workspace blocks API keys and Codex login URLs in template saves, template-edit prompts, and project chat', async (t) => {
  const oauthUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&state=live-state-99'
  const deviceUrl = 'https://auth.openai.com/codex/device?user_code=WXYZ-1234'
  const sentCalls: string[] = []
  const codexAuth: CodexAuthController = {
    async status() {
      return { state: 'pending', loginId: 'l1', authUrl: oauthUrl }
    },
    async startLogin() {
      return { loginId: 'l1', authUrl: oauthUrl }
    },
    async cancelLogin() {
      return { cancelled: true }
    },
    async logout() {
      return { state: 'unauthenticated' }
    },
    hasActiveLogin: () => true,
    containsAuthUrl: (text) => text.includes(oauthUrl),
    async dispose() {},
  }
  const { call, projectId, extractionSchemaId, schemaId, id: sourceId } = await project(t, {
    codexAuth,
    send: async (_cfg, req) => {
      sentCalls.push(req.stage)
      return { text: '{"intent":"question","focus":null}', inputTokens: 1, outputTokens: 1 }
    },
  })

  // 1. Pasting an active API key into a field note or recordDescription MUST be rejected on template saves and edits.
  await assert.rejects(
    call('initializeSchemaRevision', {
      projectId,
      name: 'Leaked Field Note',
      definition: {
        recordScope: 'records',
        recordDescription: 'Entries',
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: `Secret: ${key}` }],
      },
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('appendSchemaRevision', {
      projectId,
      extractionSchemaId,
      baseRevisionId: schemaId,
      definition: {
        recordScope: 'records',
        recordDescription: `Record desc ${key}`,
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
      },
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('renameExtractionSchema', { extractionSchemaId, name: `Bad ${key}` }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'Add year field',
      currentSchema: {
        recordScope: 'records',
        recordDescription: 'Entries',
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: `Field note with ${key}` }],
      },
      activeSourceRevisionId: sourceId,
      operationId: randomUUID(),
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'Explain this template',
      currentSchema: {
        recordScope: 'records',
        recordDescription: `Uses ${key}`,
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
      },
      activeSourceRevisionId: sourceId,
      operationId: randomUUID(),
    }),
    /secret_in_message/,
  )

  // 2. Copied Codex OAuth / device login URLs MUST be rejected in project chat, template saves, and assistant calls.
  for (const url of [oauthUrl, deviceUrl]) {
    await assert.rejects(
      call('appendProjectChat', {
        projectId,
        entry: { kind: 'message', role: 'user', text: `Sign in here: ${url}` },
      }),
      /secret_in_message/,
    )
    await assert.rejects(
      call('initializeSchemaRevision', {
        projectId,
        name: 'Auth URL Draft',
        definition: {
          recordScope: 'records',
          recordDescription: 'Entries',
          schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: url }],
        },
      }),
      /secret_in_message/,
    )
    await assert.rejects(
      call('schemaChat', {
        projectId,
        message: `My Codex link is ${url}`,
        activeSourceRevisionId: sourceId,
        operationId: randomUUID(),
      }),
      /secret_in_message/,
    )
    await assert.rejects(
      call('editSchema', {
        projectId,
        instruction: `See ${url}`,
        currentSchema: definition,
        activeSourceRevisionId: sourceId,
        operationId: randomUUID(),
      }),
      /secret_in_message/,
    )
  }

  assert.equal(sentCalls.length, 0)
  assert.deepEqual(await call('listProjectChat', { projectId }), [])
  assert.equal((await call('listSchemaRevisions', { extractionSchemaId })).length, 1)
})

test('Workspace mid-flight forget() during schemaChat classify prevents sending document contents to revoked provider', async (t) => {
  const seenStages: string[] = []
  let forgetDuringClassify: (() => Promise<unknown>) | undefined
  const { call, projectId, id: sourceId, target } = await project(t, {
    send: async (_cfg, req) => {
      seenStages.push(req.stage)
      if (seenStages.length === 1) {
        await forgetDuringClassify?.()
        return { text: '{"intent":"question","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      return { text: '{"answer":"leaked document answer"}', inputTokens: 10, outputTokens: 10 }
    },
  })
  forgetDuringClassify = () => call('forget', { id: target.id })

  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'What does page 1 say?',
      activeSourceRevisionId: sourceId,
      operationId: randomUUID(),
    }),
    /connection_missing|connection_changed/,
  )
  assert.equal(seenStages.length, 1)
})

test('Workspace operation deadline timeout rejects with provider_unavailable while cancelOperation still rejects with cancelled', async (t) => {
  const { q, lib, file } = fixture(t)
  const c = new Connections(q, 'profile', async () => {
    throw Error('unused')
  })
  const engine = new Engine(q, lib, async () => {
    throw Error('unused')
  })
  const reviews = new Reviews(q)
  let entered = Promise.withResolvers<void>()
  const app = new Workspace(
    q,
    lib,
    c,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (_cfg, _req, signal) => {
      entered.resolve()
      return await new Promise((_resolve, reject) => {
        if (signal?.aborted) return reject(Error('cancelled'))
        signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
      })
    },
    undefined,
    60, // short operation deadline for deterministic timeout test
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Timeout Check' })
  await call('importPDF', { projectId, path: file, ocr: false })
  const target = await call('addConnection', {
    provider: 'openai-compatible',
    model: 'slow-model',
    baseUrl: 'http://127.0.0.1:11434/v1',
  })
  await call('assign', { chat: target.id, extract: target.id })

  // 1. Deadline timeout -> provider_unavailable (NOT cancelled)
  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'Wait forever',
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'provider_unavailable',
  )
  assert.equal((await call('state', { projectId })).active, false)

  // 2. Explicit researcher cancelOperation before deadline -> still cancelled
  const app2 = new Workspace(
    q,
    lib,
    c,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (_cfg, _req, signal) => {
      entered.resolve()
      return await new Promise((_resolve, reject) => {
        if (signal?.aborted) return reject(Error('cancelled'))
        signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
      })
    },
    undefined,
    5_000,
  )
  entered = Promise.withResolvers<void>()
  const opId = randomUUID()
  const pending = app2.call('schemaChat', { projectId, message: 'Cancel me', operationId: opId })
  await entered.promise
  await app2.call('cancelOperation', { operationId: opId })
  await assert.rejects(pending, (err: Error) => err.message === 'cancelled')
})

test('Workspace reports reviewed=true for finalized stopped extractions and returns historical provenance on review', async (t) => {
  const { q, call, projectId, target } = await project(t)
  const targetB = await call('addConnection', {
    provider: 'openai-compatible',
    model: 'model-b-resume',
    baseUrl: 'http://127.0.0.1:11434/v1',
  })

  // 1. Finalized stopped pilot extraction with saved values MUST report reviewed=true in workspace state
  // (while NOT marking the schema ready for first approval, which requires complete).
  const stoppedRun = reading()
  stoppedRun.inputs.projectId = projectId
  stoppedRun.inputs.mode = 'sample'
  stoppedRun.inputs.batchId = randomUUID()
  stoppedRun.inputs.target = target
  const { id: stoppedId } = q.admit('stopped-pilot', stoppedRun.inputs)
  const claimed = q.claim()!
  stoppedRun.snapshot.coverage.processingComplete = false
  q.publish(claimed, 1, { snapshot: stoppedRun.snapshot, answers: stoppedRun.answers }, false)
  q.command(stoppedId, 'STOP')
  q.finish(claimed)
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === stoppedId)?.state, 'stopped')
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === stoppedId)?.reviewed, false)

  let stoppedPage = await call('review', { id: stoppedId })
  for (const val of stoppedPage.values) {
    stoppedPage = await call('decide', {
      id: stoppedId,
      version: stoppedPage.version,
      revision: stoppedPage.revision,
      valueId: val.id,
      decision: { action: 'APPROVED' },
    })
  }
  await call('finalize', { id: stoppedId, version: stoppedPage.version, revision: stoppedPage.revision })
  const stAfter = await call('state', { projectId })
  assert.equal(stAfter.jobs.find((j) => j.id === stoppedId)?.reviewed, true)
  assert.equal(stAfter.projects[0].summary.currentSchemaRevisionReviewed, false)

  // A subsequent edit on the stopped job flips reviewed back to false until re-finalized.
  stoppedPage = await call('decide', {
    id: stoppedId,
    version: stoppedPage.version,
    revision: stoppedPage.revision,
    valueId: stoppedPage.values.at(-1).id,
    decision: { action: 'EDITED', value: 1899 },
  })
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === stoppedId)?.reviewed, false)
  await call('finalize', { id: stoppedId, version: stoppedPage.version, revision: stoppedPage.revision })
  assert.equal((await call('state', { projectId })).jobs.find((j) => j.id === stoppedId)?.reviewed, true)

  // 2. Historical review cut returns version 1's original model provenance after resuming on model B for version 2.
  const histRun = reading()
  histRun.inputs.projectId = projectId
  histRun.inputs.mode = 'single'
  histRun.inputs.target = target
  histRun.inputs.model = target.model
  const { id: histId } = q.admit('hist-prov', histRun.inputs)
  const h1 = q.claim()!
  const snap1 = structuredClone(histRun.snapshot)
  snap1.coverage.processingComplete = false
  q.publish(h1, 1, { snapshot: snap1, answers: histRun.answers }, false)
  q.finish(h1, 'provider_unavailable')

  const sel2 = randomUUID()
  q.resume(histId, { ...histRun.inputs, selectionId: sel2, target: targetB, model: targetB.model })
  const h2 = q.claim()!
  const snap2 = structuredClone(histRun.snapshot)
  snap2.coverage.processingComplete = true
  for (const v of snap2.values) v.selectionId = sel2
  q.publish(h2, 1, { snapshot: snap2, answers: histRun.answers }, true)

  const v1 = await call('review', { id: histId, version: 1 })
  assert.equal(v1.version, 1)
  assert.equal(v1.provenance.model, target.model)
  assert.equal(v1.provenance.baseUrl, target.baseUrl)
  const v2 = await call('review', { id: histId })
  assert.equal(v2.version, 2)
  assert.equal(v2.provenance.model, targetB.model)
  assert.equal(v2.provenance.baseUrl, targetB.baseUrl)
})

test('Workspace catches externally rotated remembered credentials on persistence and accepts >12,000-char regeneration instructions', async (t) => {
  const initialSecret = 'sk-initial-remembered-secret-111'
  const rotatedSecret = 'sk-rotated-remembered-secret-222'
  const keyringStore = new Map<string, string>()
  let keyringGets = 0
  const { q, lib, file } = fixture(t)
  const c = new Connections(q, 'profile', async (service, account) => ({
    async getPassword() {
      keyringGets++
      return keyringStore.get(service + ':' + account) ?? null
    },
    async setPassword(value) {
      keyringStore.set(service + ':' + account, value)
    },
    async deleteCredential() {
      return keyringStore.delete(service + ':' + account)
    },
  }))
  const engine = new Engine(q, lib, async () => {
    throw Error('unused')
  })
  const reviews = new Reviews(q)
  const app = new Workspace(
    q,
    lib,
    c,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => ({
      text: JSON.stringify({ _description: 'Catalog entry', title: 'string' }),
      inputTokens: 10,
      outputTokens: 5,
    }),
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)

  const { id: projectId } = await call('createProject', { name: 'Rotation & Long Notes' })
  const imported = await call('importPDF', { projectId, path: file, ocr: false })
  const rememberedTarget = await call('addConnection', {
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: initialSecret,
    remember: true,
  })
  await call('assign', { schema: rememberedTarget.id, chat: rememberedTarget.id, extract: rememberedTarget.id })
  // Cache initialSecret via load().
  assert.equal((await c.load(rememberedTarget)).apiKey, initialSecret)

  // Externally rotate the credential in the OS keychain without calling load() again.
  for (const k of keyringStore.keys()) keyringStore.set(k, rotatedSecret)

  // Both project chat and template persistence MUST reject the rotated credential with secret_in_message,
  // and multi-field template screening MUST batch into a single fresh keychain read per remembered connection.
  const getsBeforeSave = keyringGets
  await assert.rejects(
    call('initializeSchemaRevision', {
      projectId,
      name: 'Rotated secret template',
      definition: {
        recordDescription: 'Entries',
        recordScope: 'document',
        schemaNodes: [
          { id: 'f1', name: 'field_a', type: 'string', description: 'Clean note' },
          { id: 'f2', name: 'field_b', type: 'string', description: `Oops ${rotatedSecret}` },
          { id: 'f3', name: 'field_c', type: 'string', description: 'Another clean note' },
        ],
      },
    }),
    /secret_in_message/,
  )
  assert.equal(keyringGets - getsBeforeSave, 1, 'template screening must batch into one keychain read per remembered connection')

  await assert.rejects(
    call('appendProjectChat', {
      projectId,
      entry: { kind: 'message', role: 'user', text: `New key ${rotatedSecret}` },
    }),
    /secret_in_message/,
  )
  assert.deepEqual(await call('listProjectChat', { projectId }), [])

  // Regenerating with >12,000-char field notes (100 fields x 140-char notes) succeeds through Workspace IPC.
  const longInstructions = Array.from(
    { length: 100 },
    (_, i) => `- field_${i}: ${'d'.repeat(140)}`,
  ).join('\n')
  assert.ok(longInstructions.length > 15_000)
  const generated = await call('generateSchema', {
    projectId,
    sourceRevisionIds: [imported.id],
    instructions: longInstructions,
    operationId: randomUUID(),
  })
  assert.equal(generated.definition.recordDescription, 'Catalog entry')
})

test('Chat replaces cell decisions only on explicit save, with per-value concurrency checks', async (t) => {
  let replyJson = ''
  const { call, q, projectId, id: sourceId, target } = await project(t, {
    send: async () => ({ text: replyJson, inputTokens: 10, outputTokens: 10 }),
  })

  const run = reading()
  const selId = run.inputs.selectionId
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.mode = 'single'
  run.inputs.target = target
  run.inputs.model = target.model
  const baseVal = run.snapshot.values[0]
  const tableValue = {
    ...baseVal,
    id: randomUUID(),
    selectionId: selId,
    fieldId: 'rows',
    node: { id: 'rows', name: 'rows', type: 'array', children: [{ id: 'year', name: 'year', type: 'number' }] },
    modelValue: [{ year: 1870 }, { year: 1891 }],
    path: ['records', 0, 'rows'],
    processing: 'saved',
    evidence: [],
  }
  const titleValue = {
    ...baseVal,
    id: randomUUID(),
    selectionId: selId,
    fieldId: 'title',
    node: { id: 'title', name: 'title', type: 'string' },
    modelValue: 'Old title',
    path: ['records', 0, 'title'],
    processing: 'saved',
    evidence: [],
  }
  run.snapshot.records = [{ rows: tableValue.modelValue, title: titleValue.modelValue }]
  run.snapshot.values = [tableValue, titleValue]
  run.snapshot.coverage.processingComplete = true

  const { id: jobId } = q.admit('table-cell-correction-test', run.inputs)
  const claimed = q.claim()!
  q.publish(claimed, 1, { snapshot: run.snapshot, answers: {} }, true)

  // Approve 1 individual cell inside the table.
  let page = await call('review', { id: jobId })
  page = await call('decide', {
    id: jobId,
    version: page.version,
    revision: page.revision,
    valueId: tableValue.id,
    decision: { action: 'APPROVED', path: ['records', 0, 'rows', 0, 'year'] },
  })

  // Ask chat to reject the whole table AND edit the unrelated title field.
  replyJson = JSON.stringify({
    items: [
      {
        about: 'Reject the whole table',
        value: 'v1',
        field: 'rows',
        scope: 'value',
        remove: true,
        desired: null,
        from: null,
        quote: null,
        template: null,
      },
      {
        about: 'Fix title',
        value: 'v2',
        field: 'title',
        scope: 'value',
        remove: false,
        desired: 'Corrected title',
        from: 'message',
        quote: null,
        template: null,
      },
    ],
    reply: 'I proposed updating title and noted the table.',
  })
  const proposedWithCell = await call('proposeCorrections', {
    projectId,
    extractionId: jobId,
    instruction: 'Reject the rows table and change title to Corrected title',
    operationId: randomUUID(),
  })
  assert.equal(proposedWithCell.corrections.length, 2)
  const replacement = proposedWithCell.corrections.find((c: any) => c.valueId === tableValue.id)
  assert.equal(replacement.expectedRevision, 1)
  assert.match(replacement.reason, /replaces the individual cell decisions/)
  assert.equal((await call('review', { id: jobId })).revision, page.revision)
  const save = (expectedRevision: number) => call('durableSaveCorrection', {
    id: jobId, valueId: tableValue.id, snapshotVersion: 1, action: 'REJECTED', expectedRevision,
  })
  await assert.rejects(async () => save(0), /revision_conflict/)
  await save(replacement.expectedRevision)
  page = await call('review', { id: jobId })
  assert.equal(page.values.find((v: any) => v.id === tableValue.id)?.correction?.decision.action, 'REJECTED')
  await assert.rejects(async () => save(replacement.expectedRevision), /revision_conflict/)

  // A subsequent undo must also advance the revision used by new proposals.
  await call('durableSaveCorrection', {
    id: jobId, valueId: tableValue.id, snapshotVersion: 1, action: 'PENDING', expectedRevision: 2,
  })
  replyJson = JSON.stringify({
    items: [
      {
        about: 'Reject the whole table',
        value: 'v1',
        field: 'rows',
        scope: 'value',
        remove: true,
        desired: null,
        from: null,
        quote: null,
        template: null,
      },
    ],
    reply: 'Rejecting the rows table.',
  })
  const proposedAfterUndo = await call('proposeCorrections', {
    projectId,
    extractionId: jobId,
    instruction: 'Reject the rows table',
    operationId: randomUUID(),
  })
  assert.equal(proposedAfterUndo.corrections.length, 1)
  assert.equal(proposedAfterUndo.corrections[0].valueId, tableValue.id)
  assert.equal(proposedAfterUndo.corrections[0].action, 'REJECTED')
  assert.equal(proposedAfterUndo.corrections[0].expectedRevision, 3)
  await save(3)
  const saved = await call('review', { id: jobId })
  assert.equal(saved.values.find((v: any) => v.id === tableValue.id)?.correction?.decision.action, 'REJECTED')
})

test('Workspace direct resume rejects with connection_changed when extract assignment changed unless explicitly confirmed', async (t) => {
  const { q, call, engine, projectId, request, target, schemaId } = await project(t)
  const targetB = await call('addConnection', {
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19999/v1',
    model: 'local-b',
  })

  const { id } = q.admit('resume-confirm-check', {
    ...request,
    projectId,
    schemaRevisionId: schemaId,
    sourceRevisionId: request.sourceIds[0],
    strategy: 'ARTICLE',
    generation: 'gen',
    selectionId: 'sel-a',
    model: target.model,
  })
  await call('control', { id, intent: 'PAUSE' })
  assert.equal(q.get(id).state, 'paused')

  // Reassign extract role from provider A to local B.
  await call('assign', { extract: targetB.id })

  // 1. Direct resume without replacement target and without confirmedOriginalTarget MUST fail closed!
  await assert.rejects(
    call('resume', { id, confirmedUnknown: false }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(q.get(id).state, 'paused')

  // 2. Passing both target and confirmedOriginalTarget is rejected as invalid_request.
  await assert.rejects(
    call('resume', { id, confirmedUnknown: false, target: targetB, confirmedOriginalTarget: true }),
    /invalid_request/,
  )
  assert.equal(q.get(id).state, 'paused')

  // 3. Explicit confirmedOriginalTarget: true requires pinned selectionId + controlVersion and allows keeping original active target A.
  await assert.rejects(
    call('resume', { id, confirmedUnknown: false, confirmedOriginalTarget: true }),
    (err: Error) => err.message === 'control_conflict',
  )
  const pausedJob = q.get(id)
  await call('resume', {
    id,
    confirmedUnknown: false,
    confirmedOriginalTarget: true,
    expectedSelectionId: pausedJob.inputs.selectionId,
    expectedControlVersion: pausedJob.controlVersion,
  })
  assert.equal(q.get(id).inputs.target.id, target.id)
  await call('control', { id, intent: 'STOP' })
  await engine.idle()

  // 4. Forgetting original target A blocks even confirmedOriginalTarget: true!
  const { id: id2 } = q.admit('resume-forgotten-check', {
    ...request,
    projectId,
    schemaRevisionId: schemaId,
    sourceRevisionId: request.sourceIds[0],
    strategy: 'ARTICLE',
    generation: 'gen',
    selectionId: 'sel-a2',
    model: target.model,
  })
  await call('control', { id: id2, intent: 'PAUSE' })
  await call('forget', { id: target.id })
  const pausedJob2 = q.get(id2)
  await assert.rejects(
    call('resume', {
      id: id2,
      confirmedUnknown: false,
      confirmedOriginalTarget: true,
      expectedSelectionId: pausedJob2.inputs.selectionId,
      expectedControlVersion: pausedJob2.controlVersion,
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(q.get(id2).state, 'paused')

  // 5. Switching to currently assigned replacement target B succeeds cleanly.
  await call('resume', { id: id2, confirmedUnknown: false, target: targetB })
  assert.equal(q.get(id2).inputs.target.id, targetB.id)
  await engine.idle()
})

test('Workspace screens decide values against credentials, allows placeholder local keys "text"/"name", and returns compact bounded listSchemaRevisions', async (t) => {
  const { call, q, projectId, id: sourceId, target } = await project(t)
  // Add local connections with commonly used dummy placeholder API keys matching JSON property names & enum discriminants.
  await call('addConnection', {
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19801/v1',
    model: 'local-m1',
    apiKey: 'text',
  })
  await call('addConnection', {
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19802/v1',
    model: 'local-m2',
    apiKey: 'name',
  })
  await call('addConnection', {
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19803/v1',
    model: 'local-m3',
    apiKey: 'user',
  })

  // 1. Ordinary chat messages and templates MUST NOT false-positive on structural keys "text"/"name" or discriminant "user".
  const savedMsg = await call('appendProjectChat', {
    projectId,
    entry: { kind: 'message', role: 'user', text: 'Ordinary question about the register.' },
  })
  assert.equal(savedMsg.entry.kind, 'message')

  const r1 = await call('initializeSchemaRevision', {
    projectId,
    name: 'Parish Register',
    definition: {
      recordDescription: 'One parish record',
      recordScope: 'document',
      schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
    },
  })
  const r2 = await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId: r1.extractionSchemaId,
    baseRevisionId: r1.id,
    definition: {
      recordDescription: 'One parish record v2',
      recordScope: 'document',
      schemaNodes: [
        { id: 'f1', name: 'title', type: 'string' },
        { id: 'f2', name: 'year', type: 'number' },
      ],
    },
  })
  const r3 = await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId: r1.extractionSchemaId,
    baseRevisionId: r2.id,
    definition: {
      recordDescription: 'One parish record v3',
      recordScope: 'records',
      schemaNodes: [
        { id: 'f1', name: 'title', type: 'string' },
        { id: 'f2', name: 'year', type: 'number' },
        { id: 'f3', name: 'parish', type: 'string' },
      ],
    },
  })

  // 2. listSchemaRevisions honors `limit` and returns compact summaries without duplicating schemaNodes or definition.
  const limited = await call('listSchemaRevisions', {
    extractionSchemaId: r1.extractionSchemaId,
    limit: 2,
  })
  assert.deepEqual(
    limited.map((rev: any) => rev.revisionNumber),
    [3, 2],
  )
  assert.equal(limited[0].recordScope, 'records')
  assert.equal('schemaNodes' in limited[0], false, 'listSchemaRevisions summary must omit schemaNodes')
  assert.equal('definition' in limited[0], false, 'listSchemaRevisions summary must omit definition')
  const fullR3 = await call('getSchemaRevision', { schemaRevisionId: r3.id })
  assert.equal(fullR3.schemaNodes.length, 3)

  // 3. decide rejects EDITED values containing an active credential or Codex auth URL BEFORE writing to SQLite.
  const run = reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.mode = 'single'
  run.inputs.target = target
  run.inputs.model = target.model
  const titleVal = {
    ...run.snapshot.values[0],
    id: randomUUID(),
    selectionId: run.inputs.selectionId,
    fieldId: 'title',
    node: { id: 'title', name: 'title', type: 'string' },
    modelValue: 'Original title',
    path: ['records', 0, 'title'],
    processing: 'saved',
    evidence: [],
  }
  run.snapshot.records = [{ title: 'Original title' }]
  run.snapshot.values = [titleVal]
  run.snapshot.coverage.processingComplete = true
  const { id: jobId } = q.admit('decide-secret-guard', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, true)

  const page = await call('review', { id: jobId })
  await assert.rejects(
    call('decide', {
      id: jobId,
      version: page.version,
      revision: page.revision,
      valueId: titleVal.id,
      decision: { action: 'EDITED', value: `Leaked ${key}` },
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('decide', {
      id: jobId,
      version: page.version,
      revision: page.revision,
      valueId: titleVal.id,
      decision: { action: 'EDITED', value: 'https://auth.openai.com/oauth/authorize?code=123' },
    }),
    /secret_in_message/,
  )
  const afterRejected = await call('review', { id: jobId })
  assert.equal(afterRejected.values[0].correction, null, 'rejected secret decision must not persist to SQLite')

  const savedDecision = await call('decide', {
    id: jobId,
    version: page.version,
    revision: page.revision,
    valueId: titleVal.id,
    decision: { action: 'EDITED', value: 'Clean revised title' },
  })
  assert.equal(savedDecision.values[0].correction.decision.value, 'Clean revised title')
})

test('Workspace screens editable node.id and dynamic chat payload keys, enforces 4 MiB schema cap, and compacts state.schemas with job extractionSchemaId', async (t) => {
  const { call, q, projectId, id: sourceId, target } = await project(t)
  const authUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&state=nodeid'

  // 1. HIGH #1: Editable top-level and nested node.id containing API key or auth URL are rejected without persisting.
  for (const leak of [key, authUrl]) {
    const topIdDef = {
      recordScope: 'records' as const,
      recordDescription: 'Clean record',
      schemaNodes: [{ id: `fld-${leak}`, name: 'title', type: 'string' as const }],
    }
    const nestedIdDef = {
      recordScope: 'records' as const,
      recordDescription: 'Clean record',
      schemaNodes: [
        {
          id: 'grp-1',
          name: 'group',
          type: 'object' as const,
          children: [{ id: `nested-${leak}`, name: 'item', type: 'string' as const }],
        },
      ],
    }
    for (const badDef of [topIdDef, nestedIdDef]) {
      await assert.rejects(
        call('initializeSchemaRevision', { projectId, name: 'Bad ID', definition: badDef }),
        /secret_in_message/,
      )
      await assert.rejects(
        call('schemaChat', {
          projectId,
          message: 'Describe fields',
          currentSchema: badDef,
          operationId: randomUUID(),
        }),
        /secret_in_message/,
      )
      await assert.rejects(
        call('editSchema', {
          projectId,
          instruction: 'Add year field',
          currentSchema: badDef,
          direct: true,
          operationId: randomUUID(),
        }),
        /secret_in_message/,
      )
    }
  }
  const cleanTemplate = await call('initializeSchemaRevision', {
    projectId,
    name: 'Clean Template',
    definition: {
      recordScope: 'records',
      recordDescription: 'Clean record',
      schemaNodes: [{ id: 'f-clean', name: 'title', type: 'string' }],
    },
  })
  await assert.rejects(
    call('appendSchemaRevision', {
      projectId,
      extractionSchemaId: cleanTemplate.extractionSchemaId,
      baseRevisionId: cleanTemplate.id,
      definition: {
        recordScope: 'records',
        recordDescription: 'Clean record',
        schemaNodes: [{ id: `leaked-${key}`, name: 'title', type: 'string' }],
      },
    }),
    /secret_in_message/,
  )
  assert.equal((await call('listSchemaRevisions', { extractionSchemaId: cleanTemplate.extractionSchemaId })).length, 1)

  // 2. MEDIUM #5: Dynamic JSON keys in proposal.payload and extraction-summary.details are rejected with secret_in_message.
  for (const leak of [key, authUrl]) {
    await assert.rejects(
      call('appendProjectChat', {
        projectId,
        entry: { kind: 'proposal', status: 'pending', summary: 'Safe summary', payload: { [leak]: 'ok' } },
      }),
      /secret_in_message/,
    )
    await assert.rejects(
      call('appendProjectChat', {
        projectId,
        entry: { kind: 'extraction-summary', text: 'Safe summary', details: { nested: { [leak]: 1 } } },
      }),
      /secret_in_message/,
    )
  }
  assert.deepEqual(await call('listProjectChat', { projectId }), [])

  // 3. MEDIUM #4: >4 MiB schema definition fails with schema_too_large before writing.
  const over4MiB = {
    recordScope: 'records' as const,
    recordDescription: 'Oversized template',
    schemaNodes: [{ id: 'f-huge', name: 'notes', type: 'string' as const, description: 'Z'.repeat(4 * 1024 * 1024 + 256) }],
  }
  await assert.rejects(
    call('initializeSchemaRevision', { projectId, name: 'Too Large', definition: over4MiB }),
    /schema_too_large/,
  )
  await assert.rejects(
    call('appendSchemaRevision', {
      projectId,
      extractionSchemaId: cleanTemplate.extractionSchemaId,
      baseRevisionId: cleanTemplate.id,
      definition: over4MiB,
    }),
    /schema_too_large/,
  )

  // 4. HIGH #3: 160 autosaves of a ~1 MiB template stay compact in state(), return only the head revision per
  //    extraction_schema, and historical jobs run on revision 1 still expose extractionSchemaId.
  const oneMiBDesc = 'D'.repeat(1024 * 1024)
  const bigRev1 = await call('initializeSchemaRevision', {
    projectId,
    name: 'Autosaved Register',
    definition: {
      recordScope: 'records',
      recordDescription: 'One large record v1',
      schemaNodes: [{ id: 'f-big', name: 'notes', type: 'string', description: oneMiBDesc }],
    },
  })
  // Record a historical job on revision 1 before appending 159 more autosaves.
  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.schemaRevisionId = bigRev1.id
  run.inputs.mode = 'single'
  run.inputs.target = target
  run.inputs.model = target.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: bigRev1.id }))
  const { id: oldJobId } = q.admit('historical-rev1-job', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, true)

  let headRev = bigRev1
  const nowIso = new Date().toISOString()
  // Insert 159 additional autosave revisions directly in a single transaction (simulating 160 total autosaves of ~1 MiB).
  q.write(() => {
    const insertRev = q.db.prepare(`
      INSERT INTO schema_revision(
        id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
      ) VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
    `)
    const serialized = JSON.stringify({
      recordScope: 'records',
      recordDescription: 'One large record autosaved',
      schemaNodes: [{ id: 'f-big', name: 'notes', type: 'string', description: oneMiBDesc }],
    })
    for (let revNum = 2; revNum <= 160; revNum++) {
      const revId = randomUUID()
      insertRev.run(revId, projectId, bigRev1.extractionSchemaId, revNum, 'researcher-edit', `Autosave ${revNum}`, nowIso, null, serialized)
      if (revNum === 160) headRev = { ...bigRev1, id: revId, revisionNumber: 160 }
    }
  })

  const compactState = await call('state', { projectId })
  const stateBytes = Buffer.byteLength(JSON.stringify(compactState), 'utf8')
  assert.ok(stateBytes < 10 * 1024 * 1024, `state() must stay compact after 160x 1 MiB autosaves, got ${stateBytes} bytes`)
  const templateSchemas = compactState.schemas.filter(s => s.extractionSchemaId === bigRev1.extractionSchemaId)
  assert.equal(templateSchemas.length, 1, 'state.schemas must return only the head revision per extraction_schema')
  assert.equal(templateSchemas[0].id, headRev.id)
  assert.equal(templateSchemas[0].revisionNumber, 160)
  assert.ok(templateSchemas[0].definition, 'head revision within budget includes definition')

  const historicalJob = compactState.jobs.find(j => j.id === oldJobId)
  assert.ok(historicalJob, 'historical job must be present in state.jobs')
  assert.equal(historicalJob.inputs.schemaRevisionId, bigRev1.id)
  assert.equal(historicalJob.extractionSchemaId, bigRev1.extractionSchemaId)

  // 5. HIGH #3 byte budget: when distinct templates exceed 16 MiB total definitions, newest templates keep definition
  //    while over-budget older templates omit definition (undefined) yet preserve metadata and getSchemaRevision works.
  const largeDef38MiB = {
    recordScope: 'records' as const,
    recordDescription: '3.8 MiB distinct template',
    schemaNodes: [{ id: 'f-38', name: 'notes', type: 'string' as const, description: 'B'.repeat(Math.floor(3.8 * 1024 * 1024)) }],
  }
  const extraIds: string[] = []
  for (let i = 0; i < 5; i++) {
    const created = await call('initializeSchemaRevision', {
      projectId,
      name: `Large Distinct ${i + 1}`,
      definition: largeDef38MiB,
    })
    extraIds.push(created.id)
  }
  const budgetedState = await call('state', { projectId })
  const budgetedBytes = Buffer.byteLength(JSON.stringify(budgetedState), 'utf8')
  assert.ok(budgetedBytes < 20 * 1024 * 1024, `budgeted state must stay bounded under 20 MiB, got ${budgetedBytes}`)
  // Newest distinct template keeps its definition; the oldest 3.8 MiB distinct template (5th from end -> >16 MiB) omits definition.
  const newestRow = budgetedState.schemas.find(s => s.id === extraIds[4])!
  const oldestExtraRow = budgetedState.schemas.find(s => s.id === extraIds[0])!
  assert.ok(newestRow.definition !== undefined, 'newest template within 16 MiB budget keeps definition')
  assert.equal(oldestExtraRow.definition, undefined, 'over-budget template omits definition while keeping metadata')
  assert.equal(oldestExtraRow.revisionNumber, 1)
  // On-demand fetch via getSchemaRevision still returns full definition for the omitted entry.
  const fetched = await call('getSchemaRevision', { schemaRevisionId: oldestExtraRow.id })
  assert.equal(fetched.definition.schemaNodes[0].id, 'f-38')
})

test('Workspace screens sourceCoverage and project names, commits appendProjectChat batches atomically, pins job template metadata, and aborts chat on mid-screening provider swap', async (t) => {
  const sentToModels: string[] = []
  let releaseScreening!: () => void
  let screeningStarted!: () => void
  let screeningGate: Promise<void> | null = null
  let screeningHit: Promise<void> | null = null

  const { call, q, c: connections, projectId, id: sourceId, target: localTarget } = await project(
    t,
    {
      send: async (cfg) => {
        sentToModels.push(cfg.id)
        return { text: '{"intent":"question","focus":null}', inputTokens: 1, outputTokens: 1 }
      },
    },
  )

  // 1. MEDIUM #6: sourceCoverage.sourceRepresentationRevisionId carrying an active credential or auth URL is rejected
  //    on BOTH initializeSchemaRevision and appendSchemaRevision with 0 rows written, and project names are screened too.
  const authUrl = 'https://auth.openai.com/oauth/authorize?code=src-cov'
  const basicAuth = 'https://bob:secret@proxy.example.org/v1'
  const cleanDef = {
    recordScope: 'records' as const,
    recordDescription: 'Clean parish register entry',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' as const }],
  }
  const initialTemplateCount = (await call('listExtractionSchemas', { projectId })).length
  for (const leak of [key, authUrl, basicAuth]) {
    const badCoverage = {
      complete: false as const,
      sourceCharacters: 60_000,
      omitted: [{ page: 1, start: 100, end: 200 }],
      sourceRepresentationRevisionId: `rev-${leak}`,
    }
    await assert.rejects(
      call('initializeSchemaRevision', {
        projectId,
        name: 'Leaked Coverage',
        sourceCoverage: badCoverage,
        definition: cleanDef,
      }),
      /secret_in_message/,
    )
    await assert.rejects(call('createProject', { name: `Project ${leak}` }), /secret_in_message/)
    await assert.rejects(call('renameProject', { id: projectId, name: `Project ${leak}` }), /secret_in_message/)
  }
  assert.equal((await call('listExtractionSchemas', { projectId })).length, initialTemplateCount)

  const rev1Desc900 = 'First revision description — ' + 'R'.repeat(871)
  assert.equal(rev1Desc900.length, 900)
  const rev1 = await call('initializeSchemaRevision', {
    projectId,
    name: 'Historical Register',
    definition: {
      recordScope: 'records',
      recordDescription: rev1Desc900,
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    },
  })
  for (const leak of [key, authUrl, basicAuth]) {
    await assert.rejects(
      call('appendSchemaRevision', {
        projectId,
        extractionSchemaId: rev1.extractionSchemaId,
        baseRevisionId: rev1.id,
        sourceCoverage: {
          complete: false,
          sourceCharacters: 60_000,
          omitted: [{ page: 1, start: 100, end: 200 }],
          sourceRepresentationRevisionId: `rev-${leak}`,
        },
        definition: cleanDef,
      }),
      /secret_in_message/,
    )
  }
  assert.equal((await call('listSchemaRevisions', { extractionSchemaId: rev1.extractionSchemaId })).length, 1)

  // 2. MEDIUM #3 (atomic batch check): appendProjectChat with `items` screens the whole batch before committing 0 rows on failure.
  await assert.rejects(
    call('appendProjectChat', {
      projectId,
      items: [
        { entry: { kind: 'document', sourceDocumentId: randomUUID(), name: `doc-${key}.pdf` } },
        { entry: { kind: 'step', title: 'Scope', choice: 'Many records' } },
      ],
    }),
    /secret_in_message/,
  )
  await assert.rejects(
    call('appendProjectChat', {
      projectId,
      items: [
        { entry: { kind: 'document', sourceDocumentId: randomUUID(), name: 'clean.pdf' } },
        { entry: { kind: 'step', title: 'Scope', choice: `Leaked ${key}` } },
      ],
    }),
    /secret_in_message/,
  )
  assert.deepEqual(await call('listProjectChat', { projectId }), [], 'rejected batch must commit 0 rows')

  const committedBatch = await call('appendProjectChat', {
    projectId,
    items: [
      { entry: { kind: 'document', sourceDocumentId: randomUUID(), name: 'clean.pdf' } },
      { entry: { kind: 'step', title: 'Scope', choice: 'Many records' } },
    ],
  })
  assert.equal(committedBatch.length, 2)
  assert.equal((await call('listProjectChat', { projectId })).length, 2)

  // 3. LOW #7: Paused extraction using revision 1 retains revision 1 number, recordScope, recordDescription, and name
  //    on state.jobs even after revision 2 replaces revision 1 in state.schemas.
  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.schemaRevisionId = rev1.id
  run.inputs.mode = 'single'
  run.inputs.target = localTarget
  run.inputs.model = localTarget.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: rev1.id }))
  run.snapshot.coverage.processingComplete = false
  const { id: pausedJobId } = q.admit('paused-rev1-consent', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, false)
  q.db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id=?").run(pausedJobId)

  const rev2 = await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId: rev1.extractionSchemaId,
    baseRevisionId: rev1.id,
    definition: {
      recordScope: 'document',
      recordDescription: 'Updated revision 2 description',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    },
  })
  const stateAfterRev2 = await call('state', { projectId })
  assert.equal(
    stateAfterRev2.schemas.some(s => s.id === rev1.id),
    false,
    'state.schemas carries only head revision 2',
  )
  assert.equal(stateAfterRev2.schemas.some(s => s.id === rev2.id), true)
  const pausedSummary = stateAfterRev2.jobs.find(j => j.id === pausedJobId)!
  assert.equal(pausedSummary.extractionSchemaId, rev1.extractionSchemaId)
  assert.equal(pausedSummary.schemaRevisionNumber, 1)
  assert.equal(pausedSummary.schemaRecordScope, 'records')
  assert.equal(pausedSummary.schemaRecordDescription, rev1Desc900, '900-char recordDescription must not be truncated')
  assert.equal(pausedSummary.schemaName, 'Historical Register')

  // 4. MEDIUM #8: Switching Chat from local provider A to remote provider B while Workspace async credential
  //    screening is pending aborts with connection_changed and sends 0 requests to provider B.
  const remoteTarget = await call('addConnection', {
    provider: 'openai',
    model: 'remote-gpt-b',
    apiKey: 'sk-remote-provider-b-999',
  })
  const origScan = connections.containsAnySecretIn.bind(connections)
  t.mock.method(connections, 'containsAnySecretIn', async (texts: readonly string[]) => {
    if (screeningGate) {
      screeningStarted()
      await screeningGate
    }
    return origScan(texts)
  })
  screeningHit = new Promise<void>((resolve) => { screeningStarted = resolve })
  screeningGate = new Promise<void>((resolve) => { releaseScreening = resolve })

  const inFlightChat = call('schemaChat', {
    projectId,
    message: 'Summarize this register',
    activeSourceRevisionId: sourceId,
    operationId: randomUUID(),
  })
  await screeningHit
  await call('assign', { chat: remoteTarget.id })
  releaseScreening()
  screeningGate = null

  await assert.rejects(inFlightChat, /connection_changed/)
  assert.deepEqual(sentToModels, [], 'provider B MUST NOT receive classification or document Q&A when assigned mid-screening')
})

test('Workspace pins correction destination and credential across schemaChat/editSchema -> proposeCorrections via single-use correctionToken', async (t) => {
  const sentCalls: Array<{ model: string; stage: string; apiKey?: string }> = []
  let activeKeyA = 'sk-remembered-chat-a-111'
  const { q, lib, file, root } = fixture(t)
  const store = new Map<string, string>()
  const connections = new Connections(q, root, async (_service, account) => ({
    async getPassword() { return store.get(account) ?? null },
    async setPassword(v: string) { store.set(account, v) },
    async deleteCredential() { return store.delete(account) },
  }))
  const engine = new Engine(q, lib, async () => { throw Error('unused') })
  const reviews = new Reviews(q)
  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (cfg, req) => {
      sentCalls.push({ model: cfg.id, stage: req.stage, apiKey: cfg.apiKey })
      if (req.stage === 'chat') {
        return { text: '{"intent":"correct","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      return { text: JSON.stringify({ items: [], reply: 'Checked.' }), inputTokens: 10, outputTokens: 10 }
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Pin Check' }) as { id: string }
  const { id: sourceId } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const targetA = await call('addConnection', {
    provider: 'openai',
    model: 'chat-provider-a',
    apiKey: activeKeyA,
    remember: true,
  }) as any
  const targetB = await call('addConnection', {
    provider: 'openai',
    model: 'chat-provider-b',
    apiKey: 'sk-chat-provider-b-222',
  }) as any
  await call('assign', { extract: targetA.id, chat: targetA.id, schema: targetA.id })
  const rev = await call('initializeSchemaRevision', {
    projectId,
    name: 'Test Template',
    definition,
  }) as any

  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.schemaRevisionId = rev.id
  run.inputs.mode = 'single'
  run.inputs.target = targetA
  run.inputs.model = targetA.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: rev.id }))
  const { id: extractionId } = q.admit('corr-pin-job', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, true)

  // 1. editSchema returns correctionToken when intent === 'correct' on results; switching Chat to B rejects proposeCorrections!
  const editReply = await call('editSchema', {
    projectId,
    instruction: 'Fix title to Atlante',
    currentSchema: definition,
    where: { view: 'results', results: true },
    operationId: randomUUID(),
  }) as any
  assert.equal(editReply.status, 'requested')
  assert.equal(editReply.action, 'correct')
  assert.ok(typeof editReply.correctionToken === 'string' && editReply.correctionToken.length === 36)

  await call('assign', { chat: targetB.id })
  sentCalls.length = 0
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId,
      instruction: 'Fix title to Atlante',
      correctionToken: editReply.correctionToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls, [], 'provider B MUST NOT receive extraction/document excerpts after Chat reassigned')

  // 2. Restore Chat to A, get fresh correctionToken from schemaChat, rotate A's OS-keychain credential externally -> rejected!
  await call('assign', { chat: targetA.id })
  const chatReply = await call('schemaChat', {
    projectId,
    message: 'Fix title to Atlante',
    where: { view: 'results', results: true },
    operationId: randomUUID(),
  }) as any
  assert.equal(chatReply.kind, 'requested')
  assert.equal(chatReply.action, 'correct')
  assert.ok(typeof chatReply.correctionToken === 'string' && chatReply.correctionToken.length === 36)

  // Simulate external OS-keychain credential rotation for A without going through Workspace assign/reauthorize.
  activeKeyA = 'sk-remembered-chat-a-rotated-999'
  for (const acct of store.keys()) store.set(acct, activeKeyA)
  sentCalls.length = 0
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId,
      instruction: 'Fix title to Atlante',
      correctionToken: chatReply.correctionToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls, [], 'rotated credential on A MUST NOT be dispatched using pre-rotation correctionToken')

  // 3. Reusing an already-consumed token or unknown token fails with connection_changed; fresh matching token succeeds once!
  const freshReply = await call('schemaChat', {
    projectId,
    message: 'Fix title to Atlante',
    where: { view: 'results', results: true },
    operationId: randomUUID(),
  }) as any
  sentCalls.length = 0
  const okProposal = await call('proposeCorrections', {
    projectId,
    extractionId,
    instruction: 'Fix title to Atlante',
    correctionToken: freshReply.correctionToken,
    operationId: randomUUID(),
  }) as any
  assert.equal(okProposal.reply, 'Checked.')
  assert.deepEqual(sentCalls, [{ model: 'chat-provider-a', stage: 'result-correction', apiKey: activeKeyA }])
  // Second use of the same single-use token MUST fail with connection_changed.
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId,
      instruction: 'Fix title to Atlante',
      correctionToken: freshReply.correctionToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
})

test('Workspace chains single-use editToken from proposeCorrections to automatic editSchema and rejects Schema reassignment or key rotation', async (t) => {
  const sentCalls: Array<{ model: string; stage: string; apiKey?: string }> = []
  let activeKeyA = 'sk-remembered-shared-a-111'
  let onCorrectionRequest: (() => Promise<void>) | undefined
  const { q, lib, file, root } = fixture(t)
  const store = new Map<string, string>()
  const connections = new Connections(q, root, async (_service, account) => ({
    async getPassword() { return store.get(account) ?? null },
    async setPassword(v: string) { store.set(account, v) },
    async deleteCredential() { return store.delete(account) },
  }))
  const engine = new Engine(q, lib, async () => { throw Error('unused') })
  const reviews = new Reviews(q)
  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (cfg, req) => {
      sentCalls.push({ model: cfg.id, stage: req.stage, apiKey: cfg.apiKey })
      if (req.stage === 'chat') {
        return { text: '{"intent":"correct","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      if (req.stage === 'result-correction') {
        if (onCorrectionRequest) {
          const hook = onCorrectionRequest
          onCorrectionRequest = undefined
          await hook()
        }
        return {
          text: JSON.stringify({
            items: [
              {
                about: 'Add author field',
                value: null,
                field: 'author',
                scope: 'field',
                remove: false,
                desired: null,
                from: 'message',
                quote: null,
                template: 'Add an author string field read from the document header.',
              },
            ],
            reply: 'This needs a template change.',
          }),
          inputTokens: 10,
          outputTokens: 10,
        }
      }
      if (req.stage === 'schema-edit') {
        return {
          text: JSON.stringify({
            template: { _description: 'Book record', title: 'string', author: 'string' },
            fieldDescriptions: [{ path: ['author'], description: 'Author name.' }],
          }),
          inputTokens: 10,
          outputTokens: 10,
        }
      }
      throw Error('unexpected stage: ' + req.stage)
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Edit Pin Check' }) as { id: string }
  const { id: sourceId } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const targetA = await call('addConnection', {
    provider: 'openai',
    model: 'provider-a',
    apiKey: activeKeyA,
    remember: true,
  }) as any
  const targetB = await call('addConnection', {
    provider: 'openai',
    model: 'provider-b',
    apiKey: 'sk-provider-b-222',
  }) as any
  await call('assign', { extract: targetA.id, chat: targetA.id, schema: targetA.id })
  const rev = await call('initializeSchemaRevision', { projectId, name: 'Template', definition }) as any

  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.schemaRevisionId = rev.id
  run.inputs.mode = 'single'
  run.inputs.target = targetA
  run.inputs.model = targetA.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: rev.id }))
  const { id: extractionId } = q.admit('edit-pin-job', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, true)

  // 1. Reassign Schema from A to B WHILE proposeCorrections is running -> automatic editSchema with editToken rejects with connection_changed (0 requests to B)!
  const chatReply = await call('schemaChat', {
    projectId,
    message: 'Also capture the author name',
    where: { view: 'results', results: true },
    operationId: randomUUID(),
  }) as any
  assert.ok(typeof chatReply.correctionToken === 'string')
  onCorrectionRequest = async () => {
    await call('assign', { schema: targetB.id })
  }
  const proposal = await call('proposeCorrections', {
    projectId,
    extractionId,
    instruction: 'Also capture the author name',
    correctionToken: chatReply.correctionToken,
    operationId: randomUUID(),
  }) as any
  assert.ok(typeof proposal.templateChange === 'string' && proposal.templateChange.length > 0)
  assert.ok(typeof proposal.editToken === 'string' && proposal.editToken.length === 36)

  sentCalls.length = 0
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: proposal.templateChange,
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      direct: true,
      editToken: proposal.editToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls, [], 'provider B MUST NOT receive automatic editSchema after Schema reassigned during correction')

  // 2. Restore Schema to A, rotate A's OS-keychain key between proposeCorrections and editSchema -> rejected with connection_changed!
  await call('assign', { schema: targetA.id })
  const proposal2 = await call('proposeCorrections', {
    projectId,
    extractionId,
    instruction: 'Also capture the author name',
    operationId: randomUUID(),
  }) as any
  assert.ok(typeof proposal2.editToken === 'string')
  activeKeyA = 'sk-remembered-shared-a-rotated-999'
  for (const acct of store.keys()) store.set(acct, activeKeyA)
  sentCalls.length = 0
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: proposal2.templateChange,
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      direct: true,
      editToken: proposal2.editToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls, [], 'rotated credential on A MUST NOT be dispatched using pre-rotation editToken')

  // 3. Unchanged Schema succeeds once and single-use replay rejects with connection_changed!
  const proposal3 = await call('proposeCorrections', {
    projectId,
    extractionId,
    instruction: 'Also capture the author name',
    operationId: randomUUID(),
  }) as any
  sentCalls.length = 0
  const editOk = await call('editSchema', {
    projectId,
    instruction: proposal3.templateChange,
    currentSchema: definition,
    activeSourceRevisionId: sourceId,
    direct: true,
    editToken: proposal3.editToken,
    operationId: randomUUID(),
  }) as any
  assert.equal(editOk.status, 'proposed')
  assert.deepEqual(sentCalls, [{ model: 'provider-a', stage: 'schema-edit', apiKey: activeKeyA }])
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: proposal3.templateChange,
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      direct: true,
      editToken: proposal3.editToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
})

test('Workspace aborts multi-window Codex generateSchema with connection_changed when codexLoginStart or codexLogout occurs mid-run', async (t) => {
  const longMarkdown = '# Register\n' + 'A'.repeat(49_000) + '\n\n' + 'B'.repeat(2_000)
  const { q, lib, file, root } = fixture(t)
  t.mock.method(lib, 'documentMarkdown', () => ({ markdown: longMarkdown }))
  const connections = new Connections(q, root, async () => { throw Error('missing') })
  const engine = new Engine(q, lib, async () => { throw Error('unused') })
  const reviews = new Reviews(q)

  let codexCalls = 0
  let onFirstWindow: (() => Promise<void>) | undefined
  const fakeCodexAuth: CodexAuthController = {
    status: async () => ({ state: 'authenticated' }),
    startLogin: async () => ({ loginId: 'login-switch', authUrl: 'https://auth.openai.com/oauth/authorize?state=new' }),
    cancelLogin: async () => ({ cancelled: true }),
    logout: async () => ({ state: 'unauthenticated' }),
    hasActiveLogin: () => false,
    containsAuthUrl: () => false,
    dispose: async () => {},
  }
  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    fakeCodexAuth,
    undefined,
    async (_cfg, _req) => {
      codexCalls += 1
      if (codexCalls === 1 && onFirstWindow) {
        const hook = onFirstWindow
        onFirstWindow = undefined
        await hook()
      }
      return {
        text: JSON.stringify({
          template: { _description: 'Long doc', title: 'string' },
          fieldDescriptions: [{ path: ['title'], description: 'Title.' }],
        }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Codex Epoch' }) as { id: string }
  const { id: sourceId } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const codexTarget = await call('addConnection', { provider: 'codex-cli', model: 'gpt-5' }) as any
  await call('assign', { extract: codexTarget.id, chat: codexTarget.id, schema: codexTarget.id })

  // 1. Switch Codex account ("Use another account" -> codexLoginStart) during window 1 -> window 2 aborts with connection_changed!
  codexCalls = 0
  onFirstWindow = async () => {
    await call('codexLoginStart', {})
  }
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [sourceId],
      recordScope: 'document',
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.equal(codexCalls, 1, 'window 2 MUST NOT execute after codexLoginStart switched Codex account epoch')

  // 2. Sign out (codexLogout) during window 1 -> window 2 aborts with connection_changed!
  codexCalls = 0
  onFirstWindow = async () => {
    await call('codexLogout', {})
  }
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [sourceId],
      recordScope: 'document',
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.equal(codexCalls, 1, 'window 2 MUST NOT execute after codexLogout bumped Codex auth epoch')
})

test('Workspace admit rejects superseded approved schema revisions with stale_schema after a newer revision is appended', async (t) => {
  const { call, projectId, target, schemaId, extractionSchemaId, request, engine } = await project(t)
  // Run single doc, finalize, and approve R1.
  const [singleId] = await call('admit', { ...request, mode: 'single' }) as string[]
  await engine.idle()
  await approveTitle(call, singleId)
  await call('stabiliseSchemaRevision', { schemaRevisionId: schemaId })

  // Append unapproved R2 -> admitting R1 on batch/single/sample MUST reject with stale_schema.
  const rev2 = await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId,
    baseRevisionId: schemaId,
    summary: 'Edited template',
    definition: { ...definition, recordDescription: 'Updated v2' },
  }) as { id: string }
  for (const mode of ['batch', 'single', 'sample'] as const) {
    await assert.rejects(
      call('admit', { ...request, request: randomUUID(), mode, schemaId, target }),
      /stale_schema/,
    )
  }

  // Approve R2 -> R1 is still rejected with stale_schema, while R2 succeeds!
  await call('stabiliseSchemaRevision', { schemaRevisionId: rev2.id })
  await assert.rejects(
    call('admit', { ...request, request: randomUUID(), mode: 'batch', schemaId, target }),
    /stale_schema/,
  )
  const batchIds = await call('admit', { ...request, request: randomUUID(), mode: 'batch', schemaId: rev2.id, target }) as string[]
  assert.equal(batchIds.length, 1)
  await engine.idle()
})

test('Workspace pins distinct Schema credentials and Codex auth epoch across separate Chat -> Schema edit and correction chains (#1)', async (t) => {
  const sentCalls: Array<{ model: string; stage: string; apiKey?: string }> = []
  let onChatCall: (() => Promise<void>) | undefined
  let onCorrectionCall: (() => Promise<void>) | undefined
  const { q, lib, file, root } = fixture(t)
  const store = new Map<string, string>()
  const connections = new Connections(q, root, async (_service, account) => ({
    async getPassword() { return store.get(account) ?? null },
    async setPassword(v: string) { store.set(account, v) },
    async deleteCredential() { return store.delete(account) },
  }))
  const engine = new Engine(q, lib, async () => { throw Error('unused') }, () => connections.getCodexAuthEpoch())
  const reviews = new Reviews(q)
  const fakeCodexAuth: CodexAuthController = {
    status: async () => ({ state: 'authenticated' }),
    startLogin: async () => ({ loginId: 'login-r14', authUrl: 'https://auth.openai.com/oauth/authorize?state=r14' }),
    cancelLogin: async () => ({ cancelled: true }),
    logout: async () => ({ state: 'unauthenticated' }),
    hasActiveLogin: () => false,
    containsAuthUrl: () => false,
    dispose: async () => {},
  }
  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    fakeCodexAuth,
    undefined,
    async (cfg, req) => {
      sentCalls.push({ model: cfg.id, stage: req.stage, apiKey: cfg.apiKey })
      if (req.stage === 'chat') {
        if (onChatCall) {
          const hook = onChatCall
          onChatCall = undefined
          await hook()
        }
        return { text: '{"intent":"edit","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      if (req.stage === 'result-correction') {
        if (onCorrectionCall) {
          const hook = onCorrectionCall
          onCorrectionCall = undefined
          await hook()
        }
        return {
          text: JSON.stringify({
            items: [{ about: 'Add author', value: null, field: 'author', scope: 'field', remove: false, desired: null, from: 'message', quote: null, template: 'Add author string field.' }],
            reply: 'Template update needed.',
          }),
          inputTokens: 10,
          outputTokens: 10,
        }
      }
      throw Error('schema_provider_should_not_be_called')
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Distinct Schema Pin' }) as { id: string }
  const { id: sourceId } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }

  const chatA = await call('addConnection', { provider: 'openai', model: 'chat-a', apiKey: 'sk-chat-a-session-111' }) as any
  const schemaB = await call('addConnection', { provider: 'openai', model: 'schema-b', apiKey: 'sk-schema-b-original-111', remember: true }) as any
  const schemaCodex = await call('addConnection', { provider: 'codex-cli', model: 'gpt-5' }) as any
  const rev = await call('initializeSchemaRevision', { projectId, name: 'Template', definition }) as any

  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.schemaRevisionId = rev.id
  run.inputs.mode = 'single'
  run.inputs.target = chatA
  run.inputs.model = chatA.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: rev.id }))
  const { id: extractionId } = q.admit('r14-distinct-pin-job', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, true)

  // (a1) Separate Chat A + remembered Schema B: external key rotation on B during editSchema classification -> connection_changed (0 calls to B)!
  await call('assign', { extract: chatA.id, chat: chatA.id, schema: schemaB.id })
  sentCalls.length = 0
  onChatCall = async () => {
    for (const acct of store.keys()) store.set(acct, 'sk-schema-b-rotated-999')
  }
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'Add author field',
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls.map(c => c.model), ['chat-a'], 'rotated Schema B MUST NOT be called after classification on Chat A')

  // (a2) Separate Chat A + remembered Schema B: external key rotation on B before proposeCorrections
  // rejects the first attempt with connection_changed (P4R7-1); after Desktop observes the refreshed
  // fingerprint, the retry mints editToken and an in-flight rotation during proposeCorrections rejects
  // automatic editSchema with connection_changed!
  for (const acct of store.keys()) store.set(acct, 'sk-schema-b-before-corr-222')
  sentCalls.length = 0
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId,
      instruction: 'Capture author',
      operationId: randomUUID(),
    }),
    /connection_changed/,
    'P4R7-1: external OS keychain replacement before proposeCorrections MUST reject first attempt with connection_changed',
  )
  assert.deepEqual(sentCalls, [], 'P4R7-1: rejected first proposeCorrections must not invoke LLM')
  onCorrectionCall = async () => {
    for (const acct of store.keys()) store.set(acct, 'sk-schema-b-after-corr-333')
  }
  const prop = await call('proposeCorrections', {
    projectId,
    extractionId,
    instruction: 'Capture author',
    operationId: randomUUID(),
  }) as any
  assert.ok(typeof prop.editToken === 'string')
  sentCalls.length = 0
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: prop.templateChange,
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      direct: true,
      editToken: prop.editToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls, [], 'rotated distinct Schema B MUST NOT receive automatic editSchema')

  // (b) Separate HTTP Chat A + Codex Schema: Codex account switch during editSchema classification -> connection_changed (0 calls to Codex)!
  await call('assign', { extract: chatA.id, chat: chatA.id, schema: schemaCodex.id })
  sentCalls.length = 0
  onChatCall = async () => {
    await call('codexLoginStart', {})
  }
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'Add author field',
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(sentCalls.map(c => c.model), ['chat-a'], 'replacement Codex Schema account MUST NOT be called after switch during HTTP classification')
})

test('Workspace propagates Codex account SHA-256 fingerprint across schemaChat -> proposeCorrections -> automatic editSchema (#2)', async (t) => {
  const { q, lib, file, root } = fixture(t)
  const connections = new Connections(q, root, async () => { throw Error('missing') })
  const engine = new Engine(q, lib, async () => { throw Error('unused') }, () => connections.getCodexAuthEpoch())
  const reviews = new Reviews(q)

  let liveExternalAccountFp = 'a'.repeat(64)
  const seenAccountChecks: Array<{ stage: string; expectedFp?: string; liveFp: string }> = []
  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    reviews,
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (cfg, req) => {
      // Simulate transport.codex() account/read verification on cfg.codexAccountPin without bumping codexAuthEpoch!
      seenAccountChecks.push({ stage: req.stage, expectedFp: cfg.codexAccountPin?.fingerprint, liveFp: liveExternalAccountFp })
      if (cfg.codexAccountPin) {
        if (cfg.codexAccountPin.fingerprint !== undefined && cfg.codexAccountPin.fingerprint !== liveExternalAccountFp) {
          throw Error('connection_changed')
        }
        cfg.codexAccountPin.fingerprint = liveExternalAccountFp
      }
      if (req.stage === 'chat') {
        return { text: '{"intent":"correct","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      if (req.stage === 'result-correction') {
        return {
          text: JSON.stringify({
            items: [{ about: 'Add author', value: null, field: 'author', scope: 'field', remove: false, desired: null, from: 'message', quote: null, template: 'Add author string field.' }],
            reply: 'Template update needed.',
          }),
          inputTokens: 10,
          outputTokens: 10,
        }
      }
      return {
        text: JSON.stringify({ template: { _description: 'Article', title: 'string', author: 'string' }, fieldDescriptions: [] }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Codex FP Chain' }) as { id: string }
  const { id: sourceId } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const codexTarget = await call('addConnection', { provider: 'codex-cli', model: 'gpt-5' }) as any
  await call('assign', { extract: codexTarget.id, chat: codexTarget.id, schema: codexTarget.id })
  const rev = await call('initializeSchemaRevision', { projectId, name: 'Template', definition }) as any

  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = sourceId
  run.inputs.schemaRevisionId = rev.id
  run.inputs.mode = 'single'
  run.inputs.target = codexTarget
  run.inputs.model = codexTarget.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: rev.id }))
  const { id: extractionId } = q.admit('r14-codex-fp-job', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, true)

  // 1. External Codex account switch between schemaChat classify -> proposeCorrections -> connection_changed!
  const chatReply = await call('schemaChat', {
    projectId,
    message: 'Also capture author',
    where: { view: 'results', results: true },
    operationId: randomUUID(),
  }) as any
  assert.ok(typeof chatReply.correctionToken === 'string')

  liveExternalAccountFp = 'b'.repeat(64)
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId,
      instruction: 'Also capture author',
      correctionToken: chatReply.correctionToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.equal(seenAccountChecks.at(-1)?.expectedFp, 'a'.repeat(64))

  // 2. Same account across classify -> proposeCorrections, then external switch before automatic editSchema -> connection_changed!
  liveExternalAccountFp = 'a'.repeat(64)
  const chatReply2 = await call('schemaChat', {
    projectId,
    message: 'Also capture author',
    where: { view: 'results', results: true },
    operationId: randomUUID(),
  }) as any
  const prop2 = await call('proposeCorrections', {
    projectId,
    extractionId,
    instruction: 'Also capture author',
    correctionToken: chatReply2.correctionToken,
    operationId: randomUUID(),
  }) as any
  assert.ok(typeof prop2.editToken === 'string')

  liveExternalAccountFp = 'b'.repeat(64)
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: prop2.templateChange,
      currentSchema: definition,
      activeSourceRevisionId: sourceId,
      direct: true,
      editToken: prop2.editToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.equal(seenAccountChecks.at(-1)?.stage, 'schema-edit')
  assert.equal(seenAccountChecks.at(-1)?.expectedFp, 'a'.repeat(64))
})

test('Workspace multi-document Codex pilot aborts remaining documents on codexLoginStart and external account switch (#3)', async (t) => {
  const { q, lib, file, root } = fixture(t)
  const file2 = join(root, '..', 'second-pilot-doc.pdf')
  writeFileSync(file2, '%PDF-1.4\n% second pilot document\n')
  t.after(() => rmSync(file2, { force: true }))
  const connections = new Connections(q, root, async () => { throw Error('missing') })
  const fakeCodexAuth: CodexAuthController = {
    status: async () => ({ state: 'authenticated' }),
    startLogin: async () => ({ loginId: 'login-pilot', authUrl: 'https://auth.openai.com/oauth/authorize?state=pilot' }),
    cancelLogin: async () => ({ cancelled: true }),
    logout: async () => ({ state: 'unauthenticated' }),
    hasActiveLogin: () => false,
    containsAuthUrl: () => false,
    dispose: async () => {},
  }

  let runCount = 0
  let onFirstDocRun: (() => Promise<void>) | undefined
  let liveAccountFp = 'a'.repeat(64)
  const engine = new Engine(
    q,
    lib,
    async (job, _source, _signal, codexPin) => {
      runCount += 1
      if (codexPin) {
        if (codexPin.codexAccountPin.fingerprint !== undefined && codexPin.codexAccountPin.fingerprint !== liveAccountFp) {
          throw Error('connection_changed')
        }
        codexPin.codexAccountPin.fingerprint = liveAccountFp
      }
      if (onFirstDocRun) {
        const hook = onFirstDocRun
        onFirstDocRun = undefined
        await hook()
      }
      return {
        finished: Promise.resolve().then(() => {
          q.publish(
            job,
            1,
            {
              snapshot: {
                values: [],
                records: [{ id: 'r1' }],
                coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    },
    () => connections.getCodexAuthEpoch(),
  )
  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    fakeCodexAuth,
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)
  const { id: projectId } = await call('createProject', { name: 'Codex Pilot Pin' }) as { id: string }
  const { id: source1 } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const { id: source2 } = await call('importPDF', { projectId, path: file2, ocr: false }) as { id: string }
  const codexTarget = await call('addConnection', { provider: 'codex-cli', model: 'gpt-5' }) as any
  await call('assign', { extract: codexTarget.id, chat: codexTarget.id, schema: codexTarget.id })
  const rev = await call('initializeSchemaRevision', { projectId, name: 'Pilot Template', definition }) as { id: string }

  // 1. In-app codexLoginStart while doc 1 runs -> doc 2 fails preflight with connection_changed (never enters run!).
  runCount = 0
  onFirstDocRun = async () => { await call('codexLoginStart', {}) }
  const [j1, j2] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1, source2],
    schemaId: rev.id,
    mode: 'sample',
    target: codexTarget,
  }) as string[]
  await engine.idle()
  assert.equal(q.get(j1!).state, 'complete')
  assert.equal(q.get(j2!).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(j2!)?.error, 'connection_changed')
  assert.equal(runCount, 1)

  // Clear j2 by stopping it so we can test external account switch on a fresh 2-doc pilot!
  await call('control', { id: j2!, intent: 'STOP' })
  runCount = 0
  liveAccountFp = 'a'.repeat(64)
  onFirstDocRun = async () => { liveAccountFp = 'b'.repeat(64) }
  const [j3, j4] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1, source2],
    schemaId: rev.id,
    mode: 'sample',
    target: codexTarget,
  }) as string[]
  await engine.idle()
  assert.equal(q.get(j3!).state, 'complete')
  assert.equal(q.get(j4!).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(j4!)?.error, 'connection_changed')
})

test('Workspace rejects Unicode-escaped auth URLs in project names (#4), aborts Codex assistant ops if login completes during screening (#1), pins generateToken across confirm/generate -> generateSchema (#2), and pins remembered HTTP credentials at admit time (#3)', async (t) => {
  const { q, lib, file, root } = fixture(t)
  const file2 = join(root, '..', 'r15-second-doc.pdf')
  writeFileSync(file2, '%PDF-1.4\n% second r15 document\n')
  t.after(() => rmSync(file2, { force: true }))

  const keyring = new Map<string, string>()
  const connections = new Connections(q, root, async (_service, account) => ({
    async getPassword() { return keyring.get(account) ?? null },
    async setPassword(v: string) { keyring.set(account, v) },
    async deleteCredential() { return keyring.delete(account) },
  }))

  let liveExternalCodexFp = 'a'.repeat(64)
  let assistantCalls: Array<{ model: string; stage: string; apiKey?: string; expectedFp?: string }> = []
  let nextChatIntent: 'confirm' | 'generate' = 'confirm'
  const fakeCodexAuth: CodexAuthController = {
    status: async () => ({ state: 'authenticated' }),
    startLogin: async () => ({ loginId: 'login-r15', authUrl: 'https://auth.openai.com/oauth/authorize?state=r15' }),
    cancelLogin: async () => ({ cancelled: true }),
    logout: async () => ({ state: 'unauthenticated' }),
    hasActiveLogin: () => false,
    containsAuthUrl: () => false,
    dispose: async () => {},
  }

  let runKeys: string[] = []
  let onJobStart: (() => Promise<void>) | undefined
  let blockFirstJob: Promise<void> | undefined
  let firstJobRunning: (() => void) | undefined
  const engine = new Engine(
    q,
    lib,
    async (job, _source, _signal, admissionPin) => {
      const target = job.inputs.target as any
      const baseConfig = await connections.load(target)
      if (admissionPin) {
        if (admissionPin.invalidated) {
          throw Error('connection_changed')
        }
        if (admissionPin.initialConfig) {
          if (!sameModelConfig(baseConfig, admissionPin.initialConfig)) {
            throw Error('connection_changed')
          }
        } else {
          admissionPin.initialConfig = baseConfig
        }
      }
      runKeys.push(baseConfig.apiKey ?? '')
      if (firstJobRunning) {
        const notify = firstJobRunning
        firstJobRunning = undefined
        notify()
      }
      if (onJobStart) {
        const hook = onJobStart
        onJobStart = undefined
        await hook()
      }
      const gate = blockFirstJob
      blockFirstJob = undefined
      return {
        finished: Promise.resolve().then(async () => {
          if (gate) await gate
          q.publish(
            job,
            1,
            {
              snapshot: {
                values: [],
                records: [{ id: 'r1' }],
                coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    },
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
  )

  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    fakeCodexAuth,
    undefined,
    async (cfg, req) => {
      assistantCalls.push({
        model: cfg.id,
        stage: req.stage,
        apiKey: cfg.apiKey,
        expectedFp: cfg.codexAccountPin?.fingerprint,
      })
      if (cfg.providerId === 'codex-cli' && cfg.codexAccountPin) {
        if (cfg.codexAccountPin.fingerprint !== undefined && cfg.codexAccountPin.fingerprint !== liveExternalCodexFp) {
          throw Error('connection_changed')
        }
        cfg.codexAccountPin.fingerprint = liveExternalCodexFp
      }
      if (req.stage === 'chat') {
        return { text: JSON.stringify({ intent: nextChatIntent, focus: null }), inputTokens: 10, outputTokens: 10 }
      }
      return {
        text: JSON.stringify({
          template: { _description: 'Book record', title: 'string' },
          fieldDescriptions: [{ path: ['title'], description: 'Book title.' }],
        }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)

  // #4: Unicode-escaped credentialed URLs are rejected in project names at RPC entry.
  const escapedCredUrl = 'Source https:\\u002f\\u002falice:secret@example.org'
  await assert.rejects(call('createProject', { name: escapedCredUrl }), /secret_in_message/)
  const { id: projectId } = await call('createProject', { name: 'R15 Project' }) as { id: string }
  await assert.rejects(call('renameProject', { id: projectId, name: escapedCredUrl }), /secret_in_message/)
  const { id: source1 } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const { id: source2 } = await call('importPDF', { projectId, path: file2, ocr: false }) as { id: string }

  const keyA = 'sk-remembered-schema-a-111'
  const rememberedA = await call('addConnection', {
    provider: 'openai',
    model: 'schema-provider-a',
    apiKey: keyA,
    remember: true,
  }) as any
  const targetB = await call('addConnection', {
    provider: 'openai',
    model: 'schema-provider-b',
    apiKey: 'sk-schema-provider-b-222',
  }) as any
  const codexTarget = await call('addConnection', {
    provider: 'codex-cli',
    model: 'gpt-5',
  }) as any

  // #1: Codex generateSchema & schemaChat reject with connection_changed if codexLoginStart completes during delayed screening.
  await call('assign', { extract: codexTarget.id, chat: codexTarget.id, schema: codexTarget.id })
  const origScan = connections.containsAnySecretIn.bind(connections)
  let hitScan: (() => void) | undefined
  let scanGate: Promise<void> | undefined
  t.mock.method(connections, 'containsAnySecretIn', async (texts: readonly string[]) => {
    if (hitScan && scanGate) {
      const notify = hitScan
      hitScan = undefined
      notify()
      await scanGate
    }
    return origScan(texts)
  })
  for (const op of ['generateSchema', 'schemaChat'] as const) {
    assistantCalls = []
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    hitScan = () => started.resolve()
    scanGate = release.promise
    const pending = op === 'generateSchema'
      ? call('generateSchema', { projectId, sourceRevisionIds: [source1], operationId: randomUUID() })
      : call('schemaChat', { projectId, message: 'Summarize', activeSourceRevisionId: source1, operationId: randomUUID() })
    await started.promise
    await call('codexLoginStart', {})
    release.resolve()
    scanGate = undefined
    await assert.rejects(pending, /connection_changed/)
    assert.deepEqual(assistantCalls, [], `${op} MUST send 0 requests when Codex login completes during screening`)
  }
  t.mock.restoreAll()

  // #2: schemaChat "yes" (confirm) and editSchema (generate) mint single-use generateToken that pins Schema provider, remembered key, and Codex account!
  await call('assign', { chat: rememberedA.id, schema: rememberedA.id, extract: rememberedA.id })
  nextChatIntent = 'confirm'
  const confirmChat = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  assert.equal(confirmChat.kind, 'requested')
  assert.equal(confirmChat.action, 'confirm')
  assert.ok(typeof confirmChat.generateToken === 'string' && confirmChat.generateToken.length === 36)

  // Reassigning Schema to provider B rejects confirmed generateSchema with connection_changed (0 requests to B)!
  await call('assign', { schema: targetB.id })
  assistantCalls = []
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      generateToken: confirmChat.generateToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(assistantCalls, [], 'provider B MUST NOT receive confirmed generateSchema after Schema reassignment')

  // Restoring Schema to A, minting from editSchema(intent='generate'), rotating A's remembered keychain key -> rejected!
  await call('assign', { schema: rememberedA.id })
  nextChatIntent = 'generate'
  const genFromEdit = await call('editSchema', {
    projectId,
    instruction: 'Generate a fresh template from this document',
    currentSchema: definition,
    operationId: randomUUID(),
  }) as any
  assert.equal(genFromEdit.status, 'requested')
  assert.equal(genFromEdit.action, 'generate')
  assert.ok(typeof genFromEdit.generateToken === 'string' && genFromEdit.generateToken.length === 36)

  const rotatedKeyA = 'sk-remembered-schema-a-rotated-999'
  for (const acct of keyring.keys()) keyring.set(acct, rotatedKeyA)
  assistantCalls = []
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      generateToken: genFromEdit.generateToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(assistantCalls, [], 'rotated remembered key MUST NOT run under pre-rotation generateToken')

  // Unchanged Schema succeeds once, and single-use replay rejects with connection_changed.
  nextChatIntent = 'confirm'
  const freshConfirm = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  assistantCalls = []
  const generated = await call('generateSchema', {
    projectId,
    sourceRevisionIds: [source1],
    generateToken: freshConfirm.generateToken,
    operationId: randomUUID(),
  }) as any
  assert.ok(generated.definition.schemaNodes.length > 0)
  assert.equal(assistantCalls.length, 1)
  assert.equal(assistantCalls[0]!.apiKey, rotatedKeyA)
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      generateToken: freshConfirm.generateToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )

  // Codex generateToken catches BOTH in-app codexLoginStart AND external account fingerprint switch!
  await call('assign', { chat: codexTarget.id, schema: codexTarget.id })
  liveExternalCodexFp = 'a'.repeat(64)
  const codexConfirm1 = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  await call('codexLoginStart', {})
  assistantCalls = []
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      generateToken: codexConfirm1.generateToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(assistantCalls, [])

  const codexConfirm2 = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  liveExternalCodexFp = 'b'.repeat(64)
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      generateToken: codexConfirm2.generateToken,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )

  // #3: Workspace.admit pins fresh OS-keychain credential at admission time:
  // (a) external rotation BEFORE admit rejects the first attempt with connection_changed (P4R7-1),
  //     and an explicit retry succeeds cleanly on Doc 1 under the refreshed credential (no permanent stale-cache wedge),
  // (b) external rotation DURING Doc 1 aborts Doc 2 with connection_changed,
  // (c) external rotation while Batch 2 is queued behind Batch 1 aborts Batch 2's Doc 1 with connection_changed!
  await call('assign', { extract: rememberedA.id })
  const rev = await call('initializeSchemaRevision', { projectId, name: 'R15 Template', definition }) as { id: string }

  // (a) + (b): rotate BEFORE admit to key-C -> first admit rejects with connection_changed (P4R7-1),
  // then explicit retry runs Doc 1 with key-C while rotating to key-D during Doc 1 aborts Doc 2!
  const keyC = 'sk-remembered-batch-c-333'
  const keyD = 'sk-remembered-batch-d-444'
  for (const acct of keyring.keys()) keyring.set(acct, keyC)
  runKeys = []
  await assert.rejects(
    call('admit', {
      request: randomUUID(),
      projectId,
      sourceIds: [source1, source2],
      schemaId: rev.id,
      mode: 'sample',
      target: rememberedA,
    }),
    /connection_changed/,
    'P4R7-1: first admit after external OS keychain replacement MUST reject with connection_changed',
  )
  assert.deepEqual(runKeys, [])
  onJobStart = async () => {
    for (const acct of keyring.keys()) keyring.set(acct, keyD)
  }
  const [b1, b2] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1, source2],
    schemaId: rev.id,
    mode: 'sample',
    target: rememberedA,
  }) as string[]
  await engine.idle()
  assert.equal(q.get(b1!).state, 'complete')
  assert.equal(q.get(b2!).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(b2!)?.error, 'connection_changed')
  assert.deepEqual(runKeys, [keyC])

  // Clear failed b2 before admitting a fresh job on source2 for part (c).
  await call('control', { id: b2!, intent: 'STOP' })

  // (c): Batch 1 running under key-D, Batch 2 admitted & queued under key-D, keychain rotates to key-E while Batch 2 is queued -> Batch 2 aborts!
  const keyE = 'sk-remembered-batch-e-555'
  runKeys = []
  const startedB1 = Promise.withResolvers<void>()
  const releaseB1 = Promise.withResolvers<void>()
  firstJobRunning = () => startedB1.resolve()
  blockFirstJob = releaseB1.promise
  const [runningJob] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1],
    schemaId: rev.id,
    mode: 'single',
    target: rememberedA,
  }) as string[]
  await startedB1.promise
  const [queuedJob] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source2],
    schemaId: rev.id,
    mode: 'single',
    target: rememberedA,
  }) as string[]
  // Rotate keychain while queuedJob is still queued behind runningJob!
  for (const acct of keyring.keys()) keyring.set(acct, keyE)
  releaseB1.resolve()
  await engine.idle()
  assert.equal(q.get(runningJob!).state, 'complete')
  assert.equal(q.get(queuedJob!).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(queuedJob!)?.error, 'connection_changed')
  assert.deepEqual(runKeys, [keyD], 'queued job MUST NOT run under externally rotated key E')
})

test('Workspace fails closed on locked keychain during admit/resume (#1), pins chat-confirmed extractions via extractToken (#2), checks client expectedTarget/expectedSchemaTarget (#3), and evicts admissionPins on deleteProject & forget (#10)', async (t) => {
  const { q, lib, file, root } = fixture(t)
  const file2 = join(root, '..', 'r16-second-doc.pdf')
  writeFileSync(file2, '%PDF-1.4\n% second r16 doc\n')
  t.after(() => rmSync(file2, { force: true }))

  const keyring = new Map<string, string>()
  let keyringLocked = false
  const connections = new Connections(q, root, async (_service, account) => ({
    async getPassword() {
      if (keyringLocked) throw Error('keychain locked')
      return keyring.get(account) ?? null
    },
    async setPassword(v: string) {
      if (keyringLocked) throw Error('keychain locked')
      keyring.set(account, v)
    },
    async deleteCredential() {
      if (keyringLocked) throw Error('keychain locked')
      return keyring.delete(account)
    },
  }))

  let liveExternalCodexFp = 'a'.repeat(64)
  let assistantCalls: Array<{ model: string; stage: string }> = []
  let runStarts: Array<{ model: string; apiKey?: string; expectedFp?: string }> = []
  let holdJobGate: Promise<void> | undefined
  let onJobEntered: (() => void) | undefined
  const fakeCodexAuth: CodexAuthController = {
    status: async () => ({ state: 'authenticated' }),
    startLogin: async () => ({ loginId: 'login-r16', authUrl: 'https://auth.openai.com/oauth/authorize?state=r16' }),
    cancelLogin: async () => ({ cancelled: true }),
    logout: async () => ({ state: 'unauthenticated' }),
    hasActiveLogin: () => false,
    containsAuthUrl: () => false,
    dispose: async () => {},
  }

  const engine = new Engine(
    q,
    lib,
    async (job, _source, _signal, admissionPin) => {
      const target = job.inputs.target as any
      const cfg = await connections.load(target)
      if (admissionPin) {
        if (cfg.providerId === 'codex-cli' && admissionPin.codexAccountPin.fingerprint !== undefined && admissionPin.codexAccountPin.fingerprint !== liveExternalCodexFp) {
          throw Error('connection_changed')
        }
        if (admissionPin.initialConfig && !sameModelConfig(cfg, admissionPin.initialConfig)) {
          throw Error('connection_changed')
        }
      }
      runStarts.push({ model: cfg.id, apiKey: cfg.apiKey, expectedFp: admissionPin?.codexAccountPin.fingerprint })
      if (onJobEntered) {
        const notify = onJobEntered
        onJobEntered = undefined
        notify()
      }
      const gate = holdJobGate
      holdJobGate = undefined
      return {
        finished: Promise.resolve().then(async () => {
          if (gate) await gate
          q.publish(
            job,
            1,
            {
              snapshot: {
                values: [],
                records: [{ id: 'r1' }],
                coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    },
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
  )

  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    fakeCodexAuth,
    undefined,
    async (cfg, req) => {
      assistantCalls.push({ model: cfg.id, stage: req.stage })
      if (cfg.providerId === 'codex-cli' && cfg.codexAccountPin) {
        cfg.codexAccountPin.fingerprint = liveExternalCodexFp
      }
      if (req.stage === 'chat') {
        return { text: '{"intent":"confirm","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      if (req.stage === 'result-correction') {
        return { text: JSON.stringify({ items: [], reply: 'Checked.' }), inputTokens: 10, outputTokens: 10 }
      }
      return {
        text: JSON.stringify({
          template: { _description: 'Book record', title: 'string' },
          fieldDescriptions: [{ path: ['title'], description: 'Book title.' }],
        }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)

  const { id: projectId } = await call('createProject', { name: 'R16 Guard' }) as { id: string }
  const { id: source1 } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const { id: source2 } = await call('importPDF', { projectId, path: file2, ocr: false }) as { id: string }

  const keyA = 'sk-r16-remembered-a-111'
  const targetA = await call('addConnection', {
    provider: 'openai',
    model: 'provider-a',
    apiKey: keyA,
    remember: true,
  }) as any
  const targetB = await call('addConnection', {
    provider: 'openai',
    model: 'provider-b',
    apiKey: 'sk-r16-session-b-222',
  }) as any
  const codexTarget = await call('addConnection', {
    provider: 'codex-cli',
    model: 'gpt-5',
  }) as any
  await call('assign', { chat: targetA.id, schema: targetA.id, extract: targetA.id })
  const rev = await call('initializeSchemaRevision', { projectId, name: 'R16 Template', definition }) as { id: string }

  // #1: Locked keychain during admit & resume on remembered-key connection MUST fail closed (never queue unpinned!).
  keyringLocked = true
  await assert.rejects(
    call('admit', {
      request: randomUUID(),
      projectId,
      sourceIds: [source1],
      schemaId: rev.id,
      mode: 'single',
      target: targetA,
    }),
    /keyring_unavailable/,
  )
  assert.equal((await call('state', { projectId }) as any).jobs.length, 0, 'failed keychain read MUST NOT enqueue unpinned job')
  // Create a paused job on targetA, then lock keychain and attempt resume -> MUST fail closed and remain paused!
  keyringLocked = false
  const run = await reading()
  run.inputs.projectId = projectId
  run.inputs.sourceRevisionId = source1
  run.inputs.schemaRevisionId = rev.id
  run.inputs.mode = 'single'
  run.inputs.target = targetA
  run.inputs.model = targetA.model
  run.snapshot.values = run.snapshot.values.map(v => ({ ...v, schemaRevisionId: rev.id }))
  run.snapshot.coverage.processingComplete = false
  const { id: pausedId } = q.admit('r16-locked-resume', run.inputs)
  q.publish(q.claim()!, 1, { snapshot: run.snapshot, answers: {} }, false)
  q.db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id=?").run(pausedId)

  keyringLocked = true
  await assert.rejects(call('resume', { id: pausedId, confirmedUnknown: false }), /keyring_unavailable/)
  assert.equal(q.get(pausedId).state, 'paused', 'failed keychain read on resume MUST keep job paused')
  keyringLocked = false
  await call('control', { id: pausedId, intent: 'STOP' })

  // #2: schemaChat / editSchema "yes" (confirm) mints single-use extractToken; switching Extraction A -> B rejects admit!
  await call('assign', { chat: targetA.id, schema: targetA.id, extract: targetA.id })
  const confirmChat = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  assert.equal(confirmChat.kind, 'requested')
  assert.equal(confirmChat.action, 'confirm')
  assert.ok(typeof confirmChat.extractToken === 'string' && confirmChat.extractToken.length === 36)

  // Switch Extraction to provider B while Chat stays A -> confirmed admit MUST reject with connection_changed (0 jobs for B)!
  await call('assign', { extract: targetB.id })
  runStarts = []
  await assert.rejects(
    call('admit', {
      request: randomUUID(),
      projectId,
      sourceIds: [source1],
      schemaId: rev.id,
      mode: 'single',
      target: targetB,
      extractToken: confirmChat.extractToken,
    }),
    /connection_changed/,
  )
  assert.deepEqual(runStarts, [], 'provider B MUST NOT receive chat-confirmed extraction after Extraction switched')

  // Same check via editSchema confirm + external remembered key rotation -> rejected with connection_changed!
  await call('assign', { extract: targetA.id })
  const confirmEdit = await call('editSchema', {
    projectId,
    instruction: 'yes',
    currentSchema: definition,
    operationId: randomUUID(),
  }) as any
  assert.equal(confirmEdit.status, 'requested')
  assert.equal(confirmEdit.action, 'confirm')
  assert.ok(typeof confirmEdit.extractToken === 'string' && confirmEdit.extractToken.length === 36)

  const rotatedKeyA = 'sk-r16-remembered-a-rotated-999'
  for (const acct of keyring.keys()) keyring.set(acct, rotatedKeyA)
  await assert.rejects(
    call('admit', {
      request: randomUUID(),
      projectId,
      sourceIds: [source1],
      schemaId: rev.id,
      mode: 'single',
      target: targetA,
      extractToken: confirmEdit.extractToken,
    }),
    /connection_changed/,
  )

  // Codex extractToken propagates external account fingerprint into AdmissionPin -> external account switch aborts!
  await call('assign', { chat: codexTarget.id, schema: codexTarget.id, extract: codexTarget.id })
  liveExternalCodexFp = 'a'.repeat(64)
  const codexConfirm = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  liveExternalCodexFp = 'b'.repeat(64)
  runStarts = []
  const [codexJobId] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1],
    schemaId: rev.id,
    mode: 'single',
    target: codexTarget,
    extractToken: codexConfirm.extractToken,
  }) as string[]
  await engine.idle()
  assert.equal(q.get(codexJobId!).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(codexJobId!)?.error, 'connection_changed')
  assert.deepEqual(runStarts, [])
  await call('control', { id: codexJobId!, intent: 'STOP' })

  // Valid unchanged extractToken succeeds once and single-use replay fails with connection_changed!
  await call('assign', { chat: targetB.id, schema: targetB.id, extract: targetB.id })
  const goodConfirm = await call('schemaChat', {
    projectId,
    message: 'yes',
    where: { view: 'template', results: false },
    operationId: randomUUID(),
  }) as any
  runStarts = []
  const [okJobId] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1],
    schemaId: rev.id,
    mode: 'single',
    target: targetB,
    extractToken: goodConfirm.extractToken,
  }) as string[]
  await engine.idle()
  assert.equal(q.get(okJobId!).state, 'complete')
  assert.equal(runStarts.length, 1)
  await assert.rejects(
    call('admit', {
      request: randomUUID(),
      projectId,
      sourceIds: [source2],
      schemaId: rev.id,
      mode: 'single',
      target: targetB,
      extractToken: goodConfirm.extractToken,
    }),
    /connection_changed/,
  )

  // #3: Client-captured expectedTarget / expectedSchemaTarget synchronously rejects with connection_changed when assignment switched during pre-IPC autosave!
  await call('assign', { chat: targetB.id, schema: targetB.id, extract: targetB.id })
  assistantCalls = []
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      expectedTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'What is here?',
      expectedTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'Add author',
      currentSchema: definition,
      expectedTarget: targetA,
      expectedSchemaTarget: targetB,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'Add author',
      currentSchema: definition,
      direct: true,
      expectedSchemaTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId: okJobId!,
      instruction: 'Fix title',
      expectedTarget: targetA,
      expectedSchemaTarget: targetB,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId: okJobId!,
      instruction: 'Fix title',
      expectedTarget: targetB,
      expectedSchemaTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.deepEqual(assistantCalls, [], 'mismatched expectedTarget/expectedSchemaTarget MUST reject before any model dispatch')

  // Matching expectedTarget & expectedSchemaTarget succeed normally!
  const matchedChat = await call('schemaChat', {
    projectId,
    message: 'yes',
    expectedTarget: targetB,
    expectedSchemaTarget: targetB,
    operationId: randomUUID(),
  }) as any
  assert.equal(matchedChat.kind, 'requested')

  // #10: Workspace.forget and Workspace.deleteProject immediately evict queued jobs' admissionPins!
  const { id: delProjectId } = await call('createProject', { name: 'Delete Pin Project' }) as { id: string }
  const { id: delSource1 } = await call('importPDF', { projectId: delProjectId, path: file, ocr: false }) as { id: string }
  const { id: delSource2 } = await call('importPDF', { projectId: delProjectId, path: file2, ocr: false }) as { id: string }
  const delRev = await call('initializeSchemaRevision', { projectId: delProjectId, name: 'Del Template', definition }) as { id: string }

  const entered1 = Promise.withResolvers<void>()
  const release1 = Promise.withResolvers<void>()
  onJobEntered = () => entered1.resolve()
  holdJobGate = release1.promise
  const [f1, f2] = await call('admit', {
    request: randomUUID(),
    projectId: delProjectId,
    sourceIds: [delSource1, delSource2],
    schemaId: delRev.id,
    mode: 'sample',
    target: targetB,
  }) as string[]
  await entered1.promise
  assert.equal(engine.activeAdmissionPinCount, 2)
  await call('forget', { id: targetB.id })
  assert.equal(engine.activeAdmissionPinCount, 0, 'Workspace.forget MUST immediately evict connection pins from engine memory')
  await call('control', { id: f2!, intent: 'STOP' })
  release1.resolve()
  await engine.idle()

  // Also test Workspace.deleteProject on a project with a queued job behind another project's running job!
  await call('assign', { extract: targetA.id })
  const entered2 = Promise.withResolvers<void>()
  const release2 = Promise.withResolvers<void>()
  onJobEntered = () => entered2.resolve()
  holdJobGate = release2.promise
  const [blockerJob] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source2],
    schemaId: rev.id,
    mode: 'single',
    target: targetA,
  }) as string[]
  await entered2.promise
  await call('admit', {
    request: randomUUID(),
    projectId: delProjectId,
    sourceIds: [delSource1],
    schemaId: delRev.id,
    mode: 'single',
    target: targetA,
  })
  assert.equal(engine.activeAdmissionPinCount, 2)
  await call('deleteProject', { id: delProjectId })
  assert.equal(engine.activeAdmissionPinCount, 1, 'Workspace.deleteProject MUST immediately evict deleted project admissionPins')
  release2.resolve()
  await engine.idle()
  assert.equal(q.get(blockerJob!).state, 'complete')
  assert.equal(engine.activeAdmissionPinCount, 0)
})

test('Workspace verifies expectedExtractTarget and explicit null expected targets on assistant IPCs (#1) and preserves admissionPins when forget SQLite revocation fails (#4)', async (t) => {
  const { q, lib, file, root } = fixture(t)
  const file2 = join(root, '..', 'r17-second-doc.pdf')
  writeFileSync(file2, '%PDF-1.4\n% second r17 doc\n')
  t.after(() => rmSync(file2, { force: true }))

  const keyring = new Map<string, string>()
  const connections = new Connections(q, root, async (_service, account) => ({
    async getPassword() { return keyring.get(account) ?? null },
    async setPassword(v: string) { keyring.set(account, v) },
    async deleteCredential() { return keyring.delete(account) },
  }))

  let assistantCalls = 0
  let holdGate: Promise<void> | undefined
  let onEntered: (() => void) | undefined
  const engine = new Engine(
    q,
    lib,
    async (job) => {
      if (onEntered) {
        const notify = onEntered
        onEntered = undefined
        notify()
      }
      const gate = holdGate
      holdGate = undefined
      return {
        finished: Promise.resolve().then(async () => {
          if (gate) await gate
          q.publish(
            job,
            1,
            {
              snapshot: {
                values: [],
                records: [{ id: 'r1' }],
                coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    },
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
  )

  const app = new Workspace(
    q,
    lib,
    connections,
    engine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (_cfg, req) => {
      assistantCalls++
      if (req.stage === 'chat') return { text: '{"intent":"confirm","focus":null}', inputTokens: 10, outputTokens: 10 }
      return { text: JSON.stringify({ items: [], reply: 'Ok.' }), inputTokens: 10, outputTokens: 10 }
    },
  )
  const call = (m: string, p: Record<string, unknown> = {}) => app.call(m, p)

  const { id: projectId } = await call('createProject', { name: 'R17 Pin Check' }) as { id: string }
  const { id: source1 } = await call('importPDF', { projectId, path: file, ocr: false }) as { id: string }
  const { id: source2 } = await call('importPDF', { projectId, path: file2, ocr: false }) as { id: string }
  const targetA = await call('addConnection', { provider: 'openai', model: 'model-a', apiKey: 'sk-r17-a-111' }) as any
  const targetB = await call('addConnection', { provider: 'openai', model: 'model-b', apiKey: 'sk-r17-b-222' }) as any
  const rev = await call('initializeSchemaRevision', { projectId, name: 'R17 Template', definition }) as { id: string }

  // Complete one extraction so proposeCorrections can be exercised too.
  await call('assign', { chat: targetA.id, schema: targetA.id, extract: targetA.id })
  const [doneJobId] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1],
    schemaId: rev.id,
    mode: 'single',
    target: targetA,
  }) as string[]
  await engine.idle()

  // #1a: Chat & Schema stay targetA, but Extraction switched targetA -> targetB during client autosave!
  // Passing expectedExtractTarget: targetA MUST reject across all 4 assistant IPCs with 0 dispatches!
  await call('assign', { extract: targetB.id })
  assistantCalls = 0
  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'yes',
      expectedTarget: targetA,
      expectedSchemaTarget: targetA,
      expectedExtractTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'yes',
      currentSchema: definition,
      expectedTarget: targetA,
      expectedSchemaTarget: targetA,
      expectedExtractTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('generateSchema', {
      projectId,
      sourceRevisionIds: [source1],
      expectedTarget: targetA,
      expectedExtractTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('proposeCorrections', {
      projectId,
      extractionId: doneJobId!,
      instruction: 'Fix title',
      expectedTarget: targetA,
      expectedSchemaTarget: targetA,
      expectedExtractTarget: targetA,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )

  // #1b: Explicit `null` captured target when live role is now assigned (targetA/targetB) MUST reject with connection_changed!
  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'yes',
      expectedTarget: null,
      expectedSchemaTarget: targetA,
      expectedExtractTarget: targetB,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('editSchema', {
      projectId,
      instruction: 'Add year',
      currentSchema: definition,
      direct: true,
      expectedSchemaTarget: null,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  await assert.rejects(
    call('schemaChat', {
      projectId,
      message: 'yes',
      expectedTarget: targetA,
      expectedSchemaTarget: targetA,
      expectedExtractTarget: null,
      operationId: randomUUID(),
    }),
    /connection_changed/,
  )
  assert.equal(assistantCalls, 0, 'all mismatched expectedExtractTarget / explicit-null checks MUST reject before dispatch')

  // Matching all 3 expected targets succeeds!
  const okChat = await call('schemaChat', {
    projectId,
    message: 'yes',
    expectedTarget: targetA,
    expectedSchemaTarget: targetA,
    expectedExtractTarget: targetB,
    operationId: randomUUID(),
  }) as any
  assert.equal(okChat.kind, 'requested')

  // #4: If connections.forget(id) fails BEFORE SQLite revocation commits, queued jobs MUST retain their admissionPins!
  await call('assign', { extract: targetB.id })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  onEntered = () => entered.resolve()
  holdGate = release.promise
  const [j1, j2] = await call('admit', {
    request: randomUUID(),
    projectId,
    sourceIds: [source1, source2],
    schemaId: rev.id,
    mode: 'sample',
    target: targetB,
  }) as string[]
  await entered.promise
  assert.equal(engine.activeAdmissionPinCount, 2)

  // Simulate SQLite revocation failure inside connections.forget (connection remains 'active' in DB).
  const forgetMock = t.mock.method(connections, 'forget', async () => {
    throw Error('invalid_connection')
  })
  await assert.rejects(call('forget', { id: targetB.id }), /invalid_connection/)
  assert.equal(engine.activeAdmissionPinCount, 2, 'failed forget revocation MUST NOT evict queued jobs admissionPins (#4)')
  forgetMock.mock.restore()

  // Once forget genuinely succeeds, pins ARE evicted immediately!
  await call('forget', { id: targetB.id })
  assert.equal(engine.activeAdmissionPinCount, 0, 'successful forget MUST evict connection pins')
  await call('control', { id: j2!, intent: 'STOP' })
  release.resolve()
  await engine.idle()
  assert.equal(q.get(j1!).state, 'complete')
})

test('P2 Round 2 #3 & #8: template-only ordinal>1 selection still enforces changed-provider consent and legacy decide screens assembled candidate secrets', async (t) => {
  const { call, q, projectId, id: sourceId, target: targetA, engine } = await project(t)
  const targetB = await call('addConnection', {
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19855/v1',
    model: 'local-b',
  }) as any

  const def1 = {
    recordScope: 'document' as const,
    recordDescription: 'Doc v1',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' as const }],
  }
  const def2 = {
    recordScope: 'document' as const,
    recordDescription: 'Doc v2',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string' as const },
      { id: 'f-note', name: 'note', type: 'string' as const },
    ],
  }
  const rev1 = (await call('initializeSchemaRevision', {
    projectId,
    name: 'Consent Schema',
    definition: def1,
  })) as { id: string; extractionSchemaId: string }
  const rev2 = (await call('appendSchemaRevision', {
    projectId,
    extractionSchemaId: rev1.extractionSchemaId,
    baseRevisionId: rev1.id,
    definition: def2,
  })) as { id: string }

  // Admit extraction on provider A, publish a snapshot whose modelValue contains an auth URL, then pause.
  const sel1 = randomUUID()
  const authUrl = 'https://alice:secret@proxy.example.org/v1'
  const src = q.db
    .prepare('SELECT r.generation, d.sha256, r.digest, r.documentId FROM source_revision r JOIN document d ON d.id = r.documentId WHERE r.id=?')
    .get(sourceId) as any
  const job = q.admit(randomUUID(), {
    projectId,
    sourceRevisionId: sourceId,
    documentId: src.documentId,
    sourceName: 'sample.pdf',
    sourceSha256: src.sha256,
    sourceDigest: src.digest,
    generation: src.generation,
    incompletePages: [],
    schemaRevisionId: rev1.id,
    schema: def1,
    selectionId: sel1,
    target: targetA,
    model: targetA.model,
    options: {
      strategy: 'article',
      article: {
        context: 'full',
        context_tokens: 12288,
        overlap_passages: 0,
        grounding: 'semantic',
        grounding_overflow: 'windows',
        reading: 'source_spans',
        document_overflow: 'batches',
        batches_version: 2,
      },
    },
    strategy: 'ARTICLE',
    mode: 'single',
  })
  const claimed = q.claim()!
  q.publish(
    claimed,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ title: `Leaked ${authUrl}` }],
        values: [
          {
            id: 'v-tainted-decide',
            recordId: 'rec-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: sel1,
            schemaRevisionId: rev1.id,
            node: def1.schemaNodes[0],
            modelValue: `Leaked ${authUrl}`,
            processing: 'saved',
            grounding: 'ungrounded',
            lineage: [],
            evidence: [],
          },
        ],
        coverage: { processingComplete: false, sourceGeneration: src.generation },
      },
    },
    false,
  )
  q.command(job.id, 'PAUSE')
  q.finish(claimed)

  // #8: Legacy `decide` with a clean edit on a value whose modelValue contains an auth URL MUST screen
  // the assembled candidate before SQLite write (included=0, sourceContext=null, no auth URL in candidate).
  await call('decide', {
    id: job.id,
    version: 1,
    revision: 0,
    valueId: 'v-tainted-decide',
    decision: { action: 'EDITED', value: 'Clean Researcher Title' },
  })
  const decideRow = q.db
    .prepare('SELECT included, candidate FROM correction WHERE job=? AND valueId=?')
    .get(job.id, 'v-tainted-decide') as { included: number; candidate: string | null }
  assert.equal(decideRow.included, 0, 'tainted modelValue must not set included=1 on legacy decide')
  assert.ok(decideRow.candidate, 'compatibility metadata should be preserved when node itself is clean')
  assert.equal(decideRow.candidate!.includes('alice:secret'), false, 'auth URL must NEVER enter correction.candidate')
  const parsedDecideCand = JSON.parse(decideRow.candidate!)
  assert.equal(parsedDecideCand.sourceContext, null)
  assert.equal(parsedDecideCand.fieldId, 'f-title')

  // #3: Apply a template-only change while provider A is still assigned (`ordinal === 2`, target === A).
  const head0 = (await call('durableRead', { id: job.id })) as any
  const staged = (await call('durableSaveSelection', {
    id: job.id,
    expectedVersion: head0.controlVersion,
    schemaRevisionId: rev2.id,
  })) as any
  const adopted = (await call('durableAdoptSelection', {
    id: job.id,
    expectedVersion: staged.controlVersion,
    selectionId: staged.selectionId,
    reprocessValueIds: [],
  })) as any
  assert.equal(q.selection(job.id, adopted.selectionId)?.ordinal, 2)

  // Now assign provider B to `extract` (retaining A as an active saved connection).
  await call('assign', { extract: targetB.id })

  // BOTH legacy `resume` AND `durableCommand('resume')` MUST reject without confirmedOriginalTarget: true!
  await assert.rejects(
    () => call('resume', { id: job.id, confirmedUnknown: false }),
    /connection_changed/,
  )
  await assert.rejects(
    () =>
      call('durableCommand', {
        id: job.id,
        commandId: randomUUID(),
        expectedVersion: adopted.controlVersion,
        action: 'resume',
      }),
    /connection_changed/,
  )
  assert.equal(q.get(job.id).state, 'paused')

  // Explicitly confirming original active target A succeeds cleanly!
  const resumed = (await call('durableCommand', {
    id: job.id,
    commandId: randomUUID(),
    expectedVersion: adopted.controlVersion,
    action: 'resume',
    confirmedOriginalTarget: true,
  })) as any
  assert.ok(resumed.status === 'QUEUED' || resumed.status === 'RUNNING')
  await call('control', { id: job.id, intent: 'STOP' })
  await engine.idle()
})
