import { test } from 'node:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { reading } from './reading.mts'
import { fixture, definition } from './archive.mts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { Library } from '../src/library.ts'
import { Reviews } from '../src/reviews.ts'
import { render } from '../src/export.ts'
import { Workspace } from '../src/workspace.ts'
import { Preparation } from '../src/preparation.ts'
import { models } from '../src/models.ts'
import type { CodexAuthController } from '../src/transport.ts'
const key = 'private-secret-0101'
function start(t, action?, preparation?, options?: { weights?; codexModels?; codexAuth?: CodexAuthController }) {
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
            snapshot: { records: [{ title: 'Atlante' }], values: [], coverage: { processingComplete: true } },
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
  )
  const call = (m, p = {}) => app.call(m, p)
  return { call, q, lib, file, root, c, engine, probes, starts, reviews, weightCalls }
}
async function project(t) {
  const service = start(t),
    { file, call } = service
  const { id: projectId } = await call('createProject', { name: 'Book' })
  const { id } = await call('importPDF', { projectId, path: file, ocr: false })
  const target = await call('addConnection', { provider: 'openai', model: 'test', apiKey: key })
  await call('assign', { extract: target.id, chat: target.id })
  const { id: schemaId } = await call('saveSchema', { projectId, definition })
  const request = { request: randomUUID(), sourceIds: [id], projectId, schemaId, mode: 'sample', target }
  return { ...service, projectId, id, target, schemaId, request }
}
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
  ])
    await assert.rejects(call(fn, {}))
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
    const { projects, sources, jobs, schemas } = await call('state')
    assert.deepEqual([sources, jobs, schemas], [[], [], []])
    assert.equal(projects[1].id, empty)
    assert.equal(projects[1].summary.phase, 'upload')
    assert.equal(projects[0].sourceDocumentCount, 1)
    return projects[0].summary
  }
  assert.equal((await summary()).phase, 'pilot')
  await call('admit', request)
  await engine.idle()
  assert.equal((await summary()).phase, 'approve')
  await call('approveSchema', { id: schemaId })
  assert.equal((await summary()).phase, 'review')
  const latest = await call('reprocess', { id, ocr: true })
  const data = await call('state', { projectId })
  assert.equal(data.projectId, projectId)
  assert.deepEqual(data.projectSources, [{ id: latest.id, projectId, name: latest.name }])
  assert.equal(data.jobs[0].inputs.sourceRevisionId, id)
  assert.equal(data.jobs[0].documentId, latest.documentId)
  const current = await summary()
  assert.equal(current.phase, 'batch')
  assert.equal(current.extractionCount, 1)
  assert.equal(current.staleSourceDocumentCount, 1)
  assert.equal(current.pendingExtractionSourceDocumentCount, 1)
  assert.equal(current.currentSchemaRevisionReviewed, false)
  await call('deleteProject', { id: projectId })
  assert.deepEqual((await call('state')).projectSources, [])
})
test('manual draft requires scope and real field', async (t) => {
  const { call, projectId } = await project(t)
  for (const invalid of [{ ...definition, recordScope: undefined }, { ...definition, schemaNodes: [] }, {}, null])
    await assert.rejects(call('saveSchema', { projectId, definition: invalid }))
  assert.equal((await call('state', { projectId })).schemas.length, 1)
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
test('sample vs approved and state summaries', async (t) => {
  const { call, projectId, target, schemaId, request, engine, starts, q } = await project(t)
  await assert.rejects(call('approveSchema', { id: schemaId }), /sample_required/)
  await assert.rejects(call('admit', { ...request, mode: 'single' }))
  const ids = await call('admit', request)
  await engine.idle()
  assert.deepEqual(ids, [starts[0].id])
  await call('approveSchema', { id: schemaId })
  await call('admit', { ...request, request: randomUUID(), mode: 'single' })
  await engine.idle()
  q.latest = () => {
    throw Error('snapshot read during poll')
  }
  const data = await call('state', { projectId })
  assert.equal(data.jobs.length, 2)
  const job = data.jobs[0]
  assert.equal(job.id, starts[1].id)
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
