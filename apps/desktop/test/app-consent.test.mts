import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { randomUUID } from 'node:crypto'
import { activeMethod } from 'extraction/extraction-method'
import { Connections, type Target } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Reviews } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture } from './archive.mts'
import type { PdfSelection } from '../ui/native.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

// Stub browser-only PDF.js and static asset imports pulled in transitively by App.tsx in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default "/asset"' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const {
  default: App,
  batchJobForSource,
  bindDrop,
  bindTrayQuitFlush,
  buildResumeConsentParams,
  isConnectionChangedError,
  navigateWithFlush,
  pinSelectedTemplateId,
  quitWithFlush,
  queuePdfSelection,
  resolveViewSelection,
  resumeExtractionFlow,
  sameTarget,
  shouldAutoSelectImportedDocument,
  shouldOpenCreatedTemplate,
  shouldSelectAdmittedExtraction,
} = await import('../ui/App.tsx')
const { jobControls } = await import('../ui/session.ts')

const makeTarget = (overrides: Partial<Target> = {}): Target => ({
  id: 'conn-1',
  provider: 'openai-compatible',
  model: 'Model-Original',
  baseUrl: 'http://127.0.0.1:38371/v1',
  credential: 'none',
  contextTokens: 32000,
  maxTokens: 4096,
  ...overrides,
})

test('an adopted pair of saved models resumes only the displayed selection and keeps global assignments', async t => {
  const { q, lib, root, file } = fixture(t)
  const noAccess = async () => { throw Error('unexpected external operation') }
  const conns = new Connections(q, root, noAccess)
  const calls: string[] = []
  const engine = new Engine(q, lib, async job => {
    calls.push(job.inputs.model)
    const finished = Promise.resolve().then(() => q.publish(job, 1, {
      answers: {}, snapshot: { records: [{ title: 'Synthetic' }], values: [], coverage: { processingComplete: true } },
    }, true))
    return { finished, control() {} }
  })
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), noAccess, render, noAccess)
  const assigned = await conns.add({ provider: 'codex-cli', model: 'instruction-model' })
  conns.assign({ extract: assigned.id })
  const textOnly = await conns.add({ provider: 'vllm', model: 'NuExtract3-FP8', baseUrl: 'https://example.invalid/v1' })
  const chosen = await conns.add({ provider: 'vllm', model: 'Vision-Instruct', baseUrl: 'https://example.invalid/v1' })
  const { id: projectId } = lib.create('Selection')
  const source = await lib.importPDF(projectId, file)
  const { schemaRevisionId } = await ws.call('initializeSchemaRevision', { projectId, name: 'Test', definition })
  const [id] = await ws.call('admit', {
    request: randomUUID(), mode: 'single', projectId, schemaId: schemaRevisionId, sourceIds: [source.id], target: assigned,
  })
  await engine.idle()
  const workspace = await ws.call('state', { projectId })
  const { createDesktopDurableApi } = await import('../ui/desktopDurableApi.ts')
  const api = createDesktopDurableApi((method, params) => ws.call(method, params), { getWorkspace: () => workspace })
  const listing = await api.readExtractionModels()
  const fields = listing.models.find(model => model.repo.includes(chosen.model))!
  const reasoning = listing.models.find(model => model.repo.includes(assigned.model))!
  const historical = listing.models.find(model => model.repo.includes(textOnly.model))!
  assert.deepEqual(historical.roles, ['fields'])
  assert.equal(historical.images, false)
  assert.deepEqual(fields.roles, ['fields', 'reasoning'])
  const edit = await api.control(id, { id: randomUUID(), action: 'editing', expectedVersion: q.get(id).controlVersion })
  const selection = {
    targetId: fields.key, expectedVersion: edit.controlVersion, schemaRevisionId,
    method: activeMethod(null, {}, 'ARTICLE'),
  }
  await assert.rejects(api.saveSelection(id, { ...selection, targetId: historical.key }), { code: 'reasoning_model_required' })
  await assert.rejects(api.saveSelection(id, { ...selection, targetId: historical.key, reasoningTargetId: reasoning.key }),
    { code: 'vision_unsupported' })
  await api.saveSelection(id, { ...selection, reasoningTargetId: reasoning.key })
  const staged = q.get(id)
  await api.adoptSelection(id, {
    expectedVersion: staged.controlVersion, selectionId: staged.pendingSelection, reprocessValueIds: [],
  })
  const job = { ...q.get(id), unknown: 0 }
  assert.equal(job.inputs.nuExtractVersion, undefined)
  assert.equal(job.inputs.replayKeyVersion, 4)
  const options = { job, currentTarget: assigned, callResume: (params: object) => ws.call('resume', params) }
  await assert.rejects(resumeExtractionFlow(options), /connection_changed/)
  await assert.rejects(resumeExtractionFlow({
    ...options, resumeSaved: true, job: { ...job, controlVersion: job.controlVersion - 1 },
  }), /control_conflict/)
  assert.deepEqual(calls, [assigned.model])
  await resumeExtractionFlow({ ...options, resumeSaved: true })
  await engine.idle()
  assert.deepEqual(calls, [assigned.model, chosen.model])
  assert.equal(q.get(id).inputs.selectionId, job.inputs.selectionId)
  assert.equal(q.get(id).inputs.reasoningTarget?.model, assigned.model)
  assert.equal(q.get(id).inputs.cleanRestartAfterVersion, undefined)
  assert.equal(conns.effectiveRouteTarget('fields')?.model, assigned.model)
})

test('batchJobForSource selects the active PDF job by index and never falls back to index 0', () => {
  assert.equal(batchJobForSource(['src-1', 'src-2'], ['job-1', 'job-2'], 'src-2'), 'job-2')
  assert.equal(batchJobForSource(['src-1', 'src-2'], ['job-1', 'job-2'], 'src-1'), 'job-1')
  assert.equal(batchJobForSource(['src-2'], ['job-2'], 'src-2'), 'job-2')
  assert.equal(batchJobForSource(['src-1', 'src-2'], ['job-1', 'job-2'], 'src-missing'), undefined)
})

test('resolveViewSelection preserves newly admitted jobId on re-run instead of overwriting with stale latestJobId', () => {
  // Re-run extraction: admit returns job-new while previous render still holds latestJobId = job-old.
  assert.deepEqual(
    resolveViewSelection('results', { latestJobId: 'job-old', targetJobId: 'job-new' }),
    { panel: 'results', jobId: 'job-new' },
  )

  // Even a plain show('results') before refresh lands honors pendingAdmittedJobId over stale latestJobId.
  assert.deepEqual(
    resolveViewSelection('results', { latestJobId: 'job-old', pendingAdmittedJobId: 'job-new' }),
    { panel: 'results', jobId: 'job-new' },
  )

  // Normal navigation to results without a fresh admission uses latestJobId (or stays on results panel when none).
  assert.deepEqual(
    resolveViewSelection('results', { latestJobId: 'job-old' }),
    { panel: 'results', jobId: 'job-old' },
  )
  assert.deepEqual(
    resolveViewSelection('results', {}),
    { panel: 'results', jobId: undefined },
  )

  // Without a pinned extraction other panels may follow the current template.
  assert.deepEqual(
    resolveViewSelection('chat', { latestJobId: 'job-old', targetJobId: 'job-new' }),
    { panel: 'chat', jobId: undefined },
  )
  assert.deepEqual(
    resolveViewSelection('schema', { latestJobId: 'job-old' }),
    { panel: 'schema', jobId: undefined },
  )
})

test('History → Results → Chat keeps the inspected extraction even when a newer one uses the same template', () => {
  const current = { pinnedJobId: 'first-A', latestJobId: 'second-A' }
  for (const panel of ['chat', 'schema', 'history', 'results', 'compare'] as const) {
    assert.deepEqual(resolveViewSelection(panel, current), { panel, jobId: 'first-A' })
  }
  assert.equal(resolveViewSelection('results', { ...current, targetJobId: 'chosen-B' }).jobId, 'chosen-B')
  assert.equal(resolveViewSelection('results', { ...current, pendingAdmittedJobId: 'new-run' }).jobId, 'new-run')
})

test('sameTarget checks every pinned connection field', () => {
  const base = makeTarget()
  assert.equal(sameTarget(undefined, base), false)
  assert.equal(sameTarget({ ...base }, base), true)
  for (const field of [
    { id: 'conn-2' },
    { provider: 'openai' as const },
    { model: 'Model-Other' },
    { baseUrl: 'http://127.0.0.1:38372/v1' },
    { credential: 'session' as const },
    { contextTokens: 64000 },
    { maxTokens: 8192 },
  ]) {
    assert.equal(sameTarget(makeTarget(field), base), false)
  }
})

test('explicit Resume retries only the displayed selection and never authorizes a different route', async () => {
  const target = makeTarget()
  const changed = makeTarget({ id: 'other' })
  const job = {
    id: 'paused', unknown: 2, controlVersion: 7,
    inputs: { target, selectionId: 'original' },
  } as Parameters<typeof resumeExtractionFlow>[0]['job']
  const calls: object[] = []
  const resume = (currentTarget?: Target, restart = false) => resumeExtractionFlow({
    job, currentTarget, restart, callResume: async request => { calls.push(request) },
  })
  await assert.rejects(resume(), /connection_missing/)
  await assert.rejects(resume(changed), /connection_changed/)
  assert.deepEqual(calls, [])
  assert.equal(await resume(target), true)
  assert.deepEqual(calls, [{
    id: 'paused', confirmedUnknown: true, expectedSelectionId: 'original', expectedControlVersion: 7,
  }])
  await resume(changed, true)
  assert.deepEqual(calls[1], {
    id: 'paused', confirmedUnknown: true, expectedSelectionId: 'original', expectedControlVersion: 7,
    cleanRestart: true, target: changed,
  })
})

test('picker and drop account for every selected PDF, including rejected files and partially queued groups', async () => {
  const submitted: number[][] = []
  let prepared = 0
  const files = Array.from({ length: 256 }, (_, i) => ({ ticket: i + 1, name: `file-${i + 1}.pdf` }))
  const options = {
    projectId: 'project', ocr: true, ocrModel: 'surya' as const, layout: 'single' as const,
    prepare: async () => { prepared++ },
    enqueue: async ({ files }: { files: readonly { ticket: number }[] }) => {
      submitted.push(files.map(({ ticket }) => ticket))
      const ingestions = files.map(({ ticket }) => ({
        workflowId: String(ticket), status: 'queued' as const, name: 'file.pdf', createdAt: new Date().toISOString(),
      }))
      return { ingestions, workflowIds: ingestions.map(row => row.workflowId) }
    },
  }
  const offer = (selected: number): PdfSelection => ({ selected, files: files.slice(0, selected), rejected: [] })
  assert.equal(await queuePdfSelection({ ...options, selection: offer(0) }), undefined)
  const over = await queuePdfSelection({ ...options, selection: { selected: 257, files: [], rejected: [], limit: 256 } })
  assert.match(over!, /257 selected.*No files queued.*groups of 256/)
  assert.equal(prepared, 0)
  assert.equal(submitted.length, 0)
  for (const selected of [255, 256]) {
    const report = await queuePdfSelection({ ...options, selection: offer(selected) })
    assert.equal(report, `${selected} selected. ${selected} queued.`)
    assert.deepEqual(submitted.flat(), files.slice(0, selected).map(item => item.ticket))
    assert.ok(submitted.every(group => group.length <= 50))
    submitted.length = 0
  }
  const mixed = await queuePdfSelection({ ...options, selection: {
    selected: 4, files: files.slice(0, 1),
    rejected: [
      { position: 2, reason: 'not_pdf' },
      { position: 3, reason: 'unavailable' },
      { position: 4, reason: 'filename_too_long' },
    ],
  } })
  assert.match(mixed!, /4 selected\. 1 queued\. 3 skipped\./)
  assert.match(mixed!, /Item 2.*PDF.*Item 3.*accessible.*Item 4.*180 Unicode/)
  assert.deepEqual(submitted, [[1]])
  submitted.length = 0
  const noLayout = await queuePdfSelection({
    ...options, selection: offer(2),
    prepare: async () => { throw Error('layout_missing') },
  })
  assert.equal(submitted.length, 0)
  assert.match(noLayout!, /2 selected\. 0 queued\..*download Layout/)
  assert.doesNotMatch(noLayout!, /unconfirmed|Check Sources/)
  const interrupted = await queuePdfSelection({
    ...options, selection: offer(61),
    enqueue: async params => {
      if (submitted.length) throw Error('invalid_ticket')
      return options.enqueue(params)
    },
  })
  assert.match(interrupted!, /61 selected\. 50 queued\. 11 unconfirmed.*Check Sources.*no longer available/)
  assert.equal(submitted.flat().length, 50)
})

test('bindDrop reports a blocked drop while a dialog is open and stops receiving after unmount cleanup', async () => {
  let listener: ((selection: PdfSelection) => void) | undefined
  const received: PdfSelection[] = [], blocked: PdfSelection[] = []
  const drop = (ticket: number, name: string) => ({ selected: 1, files: [{ ticket, name }], rejected: [] })
  let dialogOpen = false

  const cleanup = bindDrop(
    async (cb) => { listener = cb },
    (files) => received.push(files),
    () => dialogOpen,
    selection => blocked.push(selection),
  )

  assert.ok(listener)
  listener(drop(1, 'first.pdf'))
  assert.deepEqual(received, [drop(1, 'first.pdf')])

  // Drops while a confirmation or modal dialog is open must be ignored.
  dialogOpen = true
  listener(drop(2, 'during-dialog.pdf'))
  assert.deepEqual(blocked, [drop(2, 'during-dialog.pdf')])
  assert.equal(received.length, 1)

  dialogOpen = false
  listener(drop(3, 'after-dialog.pdf'))
  assert.equal(received.length, 2)

  // After Board unmounts (navigating to Home), stale channel callbacks must be ignored.
  cleanup()
  listener(drop(4, 'after-home.pdf'))
  assert.equal(received.length, 2)

  // Failed subscription rejects safely without unhandled rejection.
  const stopFailed = bindDrop(async () => { throw new Error('no_tauri') }, () => {}, () => false)
  stopFailed()
  await Promise.resolve()
})

test('jobControls derives status, running, terminal and Pause/Resume/Stop eligibility from one canonical table', () => {
  assert.deepEqual(jobControls({ state: 'running', intent: 'RUN' }), {
    status: 'RUNNING', running: true, terminal: false, canPause: true, canResume: false, canStop: true,
  })
  assert.deepEqual(jobControls({ state: 'running', intent: 'PAUSE' }), {
    status: 'PAUSING', running: true, terminal: false, canPause: false, canResume: false, canStop: true,
  })
  assert.deepEqual(jobControls({ state: 'running', intent: 'STOP' }), {
    status: 'STOPPING', running: true, terminal: false, canPause: false, canResume: false, canStop: false,
  })
  assert.deepEqual(jobControls({ state: 'queued', intent: 'RUN' }), {
    status: 'QUEUED', running: true, terminal: false, canPause: true, canResume: false, canStop: true,
  })
  assert.deepEqual(jobControls({ state: 'queued', intent: 'PAUSE' }), {
    status: 'PAUSED', running: true, terminal: false, canPause: false, canResume: true, canStop: true,
  })
  assert.deepEqual(jobControls({ state: 'queued', intent: 'STOP' }), {
    status: 'STOPPED', running: true, terminal: false, canPause: false, canResume: false, canStop: false,
  })
  for (const [state, status] of [['paused', 'PAUSED'], ['failed', 'FAILED'], ['interrupted', 'INTERRUPTED']] as const) {
    assert.deepEqual(jobControls({ state, intent: 'PAUSE' }), {
      status, running: false, terminal: false, canPause: false, canResume: true, canStop: true,
    })
  }
  assert.deepEqual(jobControls({ state: 'complete', intent: 'RUN' }), {
    status: 'COMPLETED', running: false, terminal: true, canPause: false, canResume: false, canStop: false,
  })
  assert.deepEqual(jobControls({ state: 'stopped', intent: 'STOP' }), {
    status: 'STOPPED', running: false, terminal: true, canPause: false, canResume: false, canStop: false,
  })
})

async function withDesktopApp(
  call: (method: string, params: object) => Promise<unknown>,
  run: (root: ReturnType<typeof createRoot>, container: HTMLElement) => Promise<void>,
) {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string; pretendToBeVisual?: boolean }) => { window: Window & Record<string, unknown> } }
  // The result reader intentionally suspends work in a hidden window.
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://tauri.localhost/', pretendToBeVisual: true,
  })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, { method, params = {} }: { method: string; params?: object }) => {
      if (cmd !== 'api') return null
      if (method === 'archive') return { recovery: false, previous: false, restart: false }
      if (method === 'hardware') return null
      return call(method, params)
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  win.matchMedia = (() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  win.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    AbortController: win.AbortController,
    AbortSignal: win.AbortSignal,
    matchMedia: win.matchMedia,
    ResizeObserver: win.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: win.localStorage, configurable: true, writable: true })

  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  try {
    await run(root, container)
  } finally {
    await React.act(async () => {
      root.unmount()
    })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      AbortController: savedGlobals.AbortController,
      AbortSignal: savedGlobals.AbortSignal,
      matchMedia: savedGlobals.matchMedia,
      ResizeObserver: savedGlobals.ResizeObserver,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
    if (savedGlobals.localStorage) {
      Object.defineProperty(globalThis, 'localStorage', savedGlobals.localStorage)
    }
  }
}

test('App transitions cleanly from loading (data: undefined) to loaded WorkspaceState with zero hook-order errors', async () => {
  let resolveState!: (value: unknown) => void
  const statePromise = new Promise(resolve => { resolveState = resolve })
  const ipcCalls: string[] = []
  await withDesktopApp(async method => {
    ipcCalls.push(method)
    return method === 'state' ? statePromise : null
  }, async (root, container) => {
    // 1. Initial render with data === undefined shows loading state.
    await React.act(async () => {
      root.render(React.createElement(App))
    })
    assert.match(container.textContent ?? '', /Opening archive…/)
    assert.ok(ipcCalls.includes('state'))

    // 2. Resolve WorkspaceState: App transitions cleanly without "Rendered more hooks than during the previous render".
    await React.act(async () => {
      resolveState({
        projects: [],
        projectSources: [],
        projectId: undefined,
        jobs: [],
        active: false,
        connections: [],
        sessionMissing: [],
        preparation: null,
        cuda: null,
        codexRuntime: null,
        modelInventory: [],
        preferences: {
          setupWizard: { completed: true, skipped: false },
          ocrModel: 'surya',
          ocrModelChosen: true,
          wizardNeeded: false,
        },
        roles: { chat: undefined, schema: undefined, extract: undefined },
        sources: [],
        schemas: [],
        extractionSchemas: [],
      })
      await Promise.resolve()
    })
    assert.doesNotMatch(container.textContent ?? '', /Opening archive…/)
    assert.match(container.textContent ?? '', /Local archive|Configure Codex|Create your first project|Projects/i)
  })
})

test('the mounted desktop keeps the first run in Chat and Results across a reprocessed PDF',
  t => openFirstExtraction(t, 'reprocess'))
test('Compare with previous run uses the inspected extraction across newer runs of the same and another template',
  t => openFirstExtraction(t, 'rerun'))
test('Open latest stays on template A when A and then B run on a new reading',
  t => openFirstExtraction(t, 'both-current'))
test('Open latest never switches to B when only B has run since reprocessing',
  t => openFirstExtraction(t, 'only-b-current'))

test('the mounted desktop offers Retry for a failed extraction and continues the same extraction from Results',
  t => openFirstExtraction(t, 'retry'))
test('the mounted desktop confirms one restart without a standalone Stop',
  t => openFirstExtraction(t, 'restart'))
test('the mounted desktop restarts a paused run even while a newer batch runs behind a stopped batch',
  t => openFirstExtraction(t, 'overlap'))
test('the mounted desktop blocks a restart that would discard pending inputs',
  t => openFirstExtraction(t, 'pending'))

async function openFirstExtraction(t: TestContext, scenario: 'reprocess' | 'rerun' | 'both-current' | 'only-b-current' | 'restart' | 'overlap' | 'pending' | 'retry') {
  const { q, lib, root, file } = fixture(t)
  const offline = async () => { throw Error('unexpected external operation') }
  const conns = new Connections(q, root, offline)
  let run = 0
  let rerunId: string | undefined
  const finishRerun = Promise.withResolvers<void>()
  const engine = new Engine(q, lib, async job => {
    const title = ++run === 1 ? 'First title' : 'Another title'
    if (run === 3 && scenario === 'retry') throw Error('provider_unavailable')
    if (run === 4) rerunId = job.id
    return {
      finished: (run === 4 ? finishRerun.promise : Promise.resolve()).then(() => q.publish(job, 1, {
        answers: {},
        snapshot: {
          records: [{ title }],
          values: [{
            id: 'value', recordId: 'article', fieldId: 'one', path: ['title'], modelValue: title,
            selectionId: job.inputs.selectionId, schemaRevisionId: job.inputs.schemaRevisionId,
            node: definition.schemaNodes[0], processing: 'saved', grounding: 'ungrounded', evidence: [], lineage: [],
          }],
          coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
        },
      }, true)),
      control() {},
    }
  })
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), offline, render, async () => ({ ready: true }),
    undefined, undefined, undefined, undefined, undefined, offline, offline, undefined, undefined, null)
  const target = await conns.add({ provider: 'openai-compatible', model: 'offline', baseUrl: 'https://example.invalid/v1' })
  conns.assign({ extract: target.id, chat: target.id })
  const { id: projectId } = lib.create('Archive')
  let source = await lib.importPDF(projectId, file)
  async function extract(schemaId: string) {
    const [id] = await ws.call('admit', { request: randomUUID(), mode: 'single', projectId, sourceIds: [source.id], schemaId, target })
    await engine.idle()
    return id
  }
  const a = await ws.call('initializeSchemaRevision', { projectId, name: 'First template', definition })
  const first = await extract(a.id)
  if (scenario === 'both-current') source = await ws.call('reprocess', { id: source.id, ocr: true })
  const second = await extract(a.id)
  if (scenario === 'only-b-current') source = await ws.call('reprocess', { id: source.id, ocr: true })
  const b = await ws.call('initializeSchemaRevision', { projectId, name: 'Second template', definition })
  const third = await extract(b.id)
  if (scenario === 'reprocess') {
    // The local clock moved backwards after the first extraction.
    const stamp = q.db.prepare('UPDATE job SET createdAt=? WHERE id=?')
    stamp.run('2026-03-01T11:10:00.000Z', first)
    stamp.run('2026-03-01T11:00:00.000Z', second)
    stamp.run('2026-03-01T11:00:00.000Z', third)
    await ws.call('reprocess', { id: source.id, ocr: true })
  }
  const replacing = scenario === 'restart' || scenario === 'pending' || scenario === 'overlap'
  let otherBatchId: string | undefined
  let paused: ReturnType<typeof q.get> | undefined
  let replacementRevision: string | undefined
  const commands: string[] = []
  if (replacing) {
    const [active] = engine.admit({ request: randomUUID(), mode: 'single', projectId, sourceIds: [source.id], schemaId: b.id, target })
    engine.control(active.id, 'PAUSE')
    await engine.idle()
    if (scenario === 'pending') {
      q.durableCommand(active.id, { id: randomUUID(), expectedVersion: q.get(active.id).controlVersion, action: 'editing' })
    }
    paused = q.get(active.id)
    assert.equal(paused.state, 'paused')
    replacementRevision = lib.saveSchema(projectId, {
      ...definition, recordDescription: 'Revised article', schemaNodes: [{ ...definition.schemaNodes[0], description: 'Full title' }],
    }).id
    if (scenario === 'overlap') {
      lib.approve(replacementRevision)
      lib.approve(a.id)
      const batch = (schemaId: string) => engine.admit({
        request: randomUUID(), mode: 'batch', projectId, sourceIds: [source.id], schemaId, target,
      })[0]!
      otherBatchId = batch(replacementRevision).id
      const stopped = batch(a.id)
      engine.control(stopped.id, 'STOP')
      assert.equal(q.get(stopped.id).state, 'stopped')
    }
  }
  let lastResult: string | undefined
  await withDesktopApp(async (method, params) => {
    if (method === 'control' || method === 'admit') commands.push(method)
    if (method === 'durablePage') lastResult = (params as { id: string }).id
    return ws.call(method, params)
  }, async (root, container) => {
    const findButton = async (label: RegExp, last = false) => {
      const match = () => [...container.querySelectorAll('button')]
        .filter(el => !el.disabled && !el.closest('[hidden]') && label.test(el.getAttribute('aria-label') || el.textContent?.trim() || ''))
        .at(last ? -1 : 0)
      for (let i = 0; i < 160 && !match(); i++) await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
      const el = match()
      assert.ok(el, 'Missing button ' + label + ' in ' + container.textContent?.slice(-650))
      return el
    }
    const click = async (label: RegExp, last = false) => {
      const el = await findButton(label, last)
      await React.act(async () => el.click())
    }
    await React.act(async () => root.render(React.createElement(App)))
    await click(/Source Documents in Archive/)
    await click(/Catalog à\.pdf/)
    if (scenario === 'retry') {
      assert.equal(q.get(third).state, 'failed')
      await click(/Open results: failed/i)
      await findButton(/^Retry extraction$/)
      assert.doesNotMatch(container.textContent ?? '', /Resume · Field values/)
      const retry = await findButton(/^Retry$/)
      assert.match(container.textContent ?? '', /Retry · Field values/)
      finishRerun.resolve()
      await React.act(async () => { retry.click() })
      await engine.idle()
      assert.equal(rerunId, third)
      assert.equal(q.get(third).state, 'complete')
      assert.equal(run, 4)
      return
    }
    if (paused) {
      if (scenario === 'pending') {
        await findButton(/Stop$/)
        for (let i = 0; i < 80 && !container.textContent?.includes('staged input changes'); i++) {
          await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
        }
        const restart = [...container.querySelectorAll('button')].find(el => /Run again with the current template/.test(el.textContent ?? ''))
        assert.ok(restart?.disabled, container.textContent?.slice(-650))
        assert.deepEqual(q.get(paused.id), paused)
        assert.deepEqual(commands, [])
        return
      }
      try {
        if (otherBatchId) {
          await click(/^History$/)
          await findButton(/^Open Extraction of/)
          const row = [...container.querySelectorAll('li')].find(item => /paused/i.test(item.textContent ?? ''))
          const open = row?.querySelector<HTMLButtonElement>('button[aria-label^="Open Extraction of"]')
          assert.ok(open, container.textContent?.slice(-650))
          await React.act(async () => open.click())
          await click(/^Back to chat$/)
        }
        await click(/Run again with the current template/)
        await findButton(/^Confirm stop$/)
        assert.deepEqual(q.get(paused.id), paused)
        await click(/^Confirm stop$/)
        await findButton(/^Pause$/)
        assert.deepEqual(commands, ['admit'])
        assert.equal(q.get(paused.id).state, 'stopped')
        if (otherBatchId) {
          assert.equal(rerunId, otherBatchId)
          assert.equal(q.get(otherBatchId).state, 'running')
          const newest = (await ws.call('state', { projectId })).jobs[0]!
          assert.notEqual(newest.id, otherBatchId)
          assert.equal(newest.state, 'queued')
          assert.equal(newest.inputs.schemaRevisionId, replacementRevision)
        } else {
          assert.ok(rerunId)
          assert.equal(q.get(rerunId).inputs.schemaRevisionId, replacementRevision)
        }
      } finally {
        finishRerun.resolve()
        await engine.idle()
      }
      return
    }
    await click(/^History$/)
    await click(/^Open Extraction of/, true)
    await findButton(/First title/i)
    await click(/^Back to chat$/)
    assert.equal(lastResult, first)
    await click(/^Open results:/)
    await findButton(/First title/i)
    assert.equal(lastResult, first)
    if (scenario === 'reprocess') {
      assert.match(container.textContent ?? '', /earlier reading of the PDF/)
      return
    }
    if (scenario === 'both-current') {
      await click(/^Open latest$/)
      await findButton(/Another title/i)
      assert.equal(lastResult, second)
      return
    }
    if (scenario === 'only-b-current') {
      assert.ok(![...container.querySelectorAll('button')].some(el => el.textContent?.trim() === 'Open latest'))
      await click(/^Back to chat$/)
      await click(/^History$/)
      await click(/^Open Extraction of/)
      await findButton(/Another title/i)
      assert.equal(lastResult, third)
      return
    }

    assert.doesNotMatch(container.textContent ?? '', /Compare with previous run/)
    try {
      await click(/^Re-run extraction$/)
      // Let the rail observe this run in progress, just as on the Web.
      await findButton(/^Pause$/)
    } finally {
      finishRerun.resolve()
      await engine.idle()
    }
    assert.ok(rerunId)
    await click(/^Compare with previous run$/)
    const swap = await findButton(/^Swap earlier and later runs$/)
    const pair = [...swap.parentElement!.querySelectorAll('select')].map(select => select.value)
    assert.deepEqual(pair, [first, rerunId])
  })
}

test('Round 3 HIGH #1: pinSelectedTemplateId preserves pending newly created/imported template B before async refresh includes it', () => {
  const summaries = [
    {
      id: 'schema-A',
      projectContextId: 'proj-1',
      name: 'Template A',
      createdAt: '2026-12-01T00:00:00.000Z',
      latestRevisionId: 'rev-A1',
      latestRevisionNumber: 1,
      latestOrigin: 'suggestion' as const,
      latestSummary: 'Initial',
      latestCreatedAt: '2026-12-01T00:00:00.000Z',
      latestStabilisedAt: '2026-12-01T00:01:00.000Z',
      latestFieldCount: 3,
      hasStabilisedRevision: true,
      extractionCount: 1,
    },
  ]

  // Newly created or Excel-imported schema-B selected BEFORE workspace refresh returns it: MUST stay pinned to B.
  assert.equal(pinSelectedTemplateId('schema-B', summaries, 'schema-B'), 'schema-B')

  // Once workspace refresh returns schema-B, pendingCreatedSchemaId clears and B remains selected.
  const refreshed = [...summaries, { ...summaries[0]!, id: 'schema-B', name: 'Template B', latestRevisionId: 'rev-B1', latestStabilisedAt: null, hasStabilisedRevision: false }]
  assert.equal(pinSelectedTemplateId('schema-B', refreshed, null), 'schema-B')

  // Only a genuinely deleted non-pending template falls back to A.
  assert.equal(pinSelectedTemplateId('schema-deleted', summaries, null), 'schema-A')
})

test('Round 3 MEDIUM #9: bindTrayQuitFlush flushes dirty edits and acknowledges quit_flush_ack (ok true/false), and quitWithFlush aborts exit on flush failure', async () => {
  const order: string[] = []
  const errors: unknown[] = []
  let shouldFail = false
  let emitTrayQuit!: (id: string) => void | Promise<void>
  let unlistened = false
  const unbind = bindTrayQuitFlush(
    async handler => {
      emitTrayQuit = handler
      return () => { unlistened = true }
    },
    () => async () => {
      order.push('flush')
      if (shouldFail) throw new Error('Template save conflict')
    },
    async (id, ok) => { order.push(`ack:${id}:${ok}`) },
    reason => errors.push(reason),
  )
  await Promise.resolve()
  await emitTrayQuit('tray-req-42')
  assert.deepEqual(order, ['flush', 'ack:tray-req-42:true'])
  assert.equal(errors.length, 0)

  // On flush failure/conflict, Tray Quit acks ok=false and surfaces the error so Rust aborts exit and re-shows the window.
  shouldFail = true
  await emitTrayQuit('tray-req-43')
  assert.deepEqual(order, ['flush', 'ack:tray-req-42:true', 'flush', 'ack:tray-req-43:false'])
  assert.equal(errors.length, 1)

  unbind()
  assert.equal(unlistened, true)

  // In-app Quit FREE aborts exit when flush fails (conflict or save failure).
  let exitCalled = false
  await assert.rejects(
    () => quitWithFlush(
      async () => { throw new Error('Resolve the template conflict before quitting so your edits are not lost.') },
      async () => { exitCalled = true },
    ),
    /template conflict/i,
  )
  assert.equal(exitCalled, false)
})

test('Round 4 HIGH #1 & #2: bindTrayQuitFlush surfaces listener registration failures and navigateWithFlush aborts leaving document on save error/conflict', async () => {
  // HIGH #1: Tauri listen registration error MUST reach onError rather than being silently swallowed.
  const registrationErrors: unknown[] = []
  const unbindFailed = bindTrayQuitFlush(
    async () => { throw new Error('event.listen not allowed') },
    () => null,
    async () => {},
    reason => registrationErrors.push(reason),
  )
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(registrationErrors.length, 1)
  assert.match(String(registrationErrors[0]), /event\.listen not allowed/)
  unbindFailed()

  // HIGH #2: navigateWithFlush flushes before navigating and aborts navigation if flush fails or hits conflict.
  const events: string[] = []
  await navigateWithFlush(
    async () => { events.push('flushed') },
    () => { events.push('navigated') },
  )
  assert.deepEqual(events, ['flushed', 'navigated'])

  let leftDocument = false
  await assert.rejects(
    () => navigateWithFlush(
      async () => { throw new Error('Could not save your template edits before quitting: Keychain locked') },
      () => { leftDocument = true },
    ),
    /Keychain locked/i,
  )
  assert.equal(leftDocument, false)
})

test('Round 6 MEDIUM #10: shouldAutoSelectImportedDocument refuses to override navigation to another document or project while PDF import ran', () => {
  const origin = { projectId: 'proj-A', documentId: 'doc-1', navGen: 3 }
  // Stayed on the same project & document with unchanged navGen -> auto-select imported PDF.
  assert.equal(shouldAutoSelectImportedDocument(origin, { projectId: 'proj-A', documentId: 'doc-1', navGen: 3 }, 'doc-imported'), true)
  // Navigated to doc-2 in same project during import -> MUST NOT override.
  assert.equal(shouldAutoSelectImportedDocument(origin, { projectId: 'proj-A', documentId: 'doc-2', navGen: 4 }, 'doc-imported'), false)
  // Navigated to proj-B during import -> MUST NOT pair proj-A's doc with proj-B.
  assert.equal(shouldAutoSelectImportedDocument(origin, { projectId: 'proj-B', documentId: 'doc-9', navGen: 4 }, 'doc-imported'), false)
  // Navigated away and back during import (navGen advanced) -> respects user's newer navigation.
  assert.equal(shouldAutoSelectImportedDocument(origin, { projectId: 'proj-A', documentId: 'doc-1', navGen: 5 }, 'doc-imported'), false)
  // Started on Project overview (empty documentId) -> stays on overview.
  assert.equal(shouldAutoSelectImportedDocument({ projectId: 'proj-A', documentId: '', navGen: 1 }, { projectId: 'proj-A', documentId: '', navGen: 1 }, 'doc-imported'), false)

  // Round 7 MEDIUM #7: shouldSelectAdmittedExtraction refuses to undo navigation to another doc/project during admission.
  assert.equal(shouldSelectAdmittedExtraction(origin, { projectId: 'proj-A', documentId: 'doc-1', navGen: 3 }, 'job-new'), true)
  assert.equal(shouldSelectAdmittedExtraction(origin, { projectId: 'proj-A', documentId: 'doc-2', navGen: 4 }, 'job-new'), false)
  assert.equal(shouldSelectAdmittedExtraction(origin, { projectId: 'proj-B', documentId: 'doc-9', navGen: 4 }, 'job-new'), false)
  assert.equal(shouldSelectAdmittedExtraction(origin, { projectId: 'proj-A', documentId: 'doc-1', navGen: 5 }, 'job-new'), false)
  assert.equal(shouldSelectAdmittedExtraction(origin, origin, undefined), false)
})

test('Round 8 HIGH #3, MEDIUM #10 & #11: direct resume refreshes without retry on connection_changed, admission checks rail view, and blank template creation respects later navigation', async () => {
  // HIGH #3: isConnectionChangedError detects both string and Error rejections.
  assert.equal(isConnectionChangedError('connection_changed'), true)
  assert.equal(isConnectionChangedError(new Error('connection_changed')), true)
  assert.equal(isConnectionChangedError({ code: 'connection_changed' }), true)
  assert.equal(isConnectionChangedError(new Error('network_timeout')), false)

  // HIGH #3: Consent payload sends confirmedOriginalTarget: true ONLY when keeping original target, never alongside target.
  const targetA = makeTarget({ id: 'conn-A', model: 'gpt-4o-A' })
  const targetB = makeTarget({ id: 'conn-B', model: 'gpt-4o-B' })
  assert.deepEqual(buildResumeConsentParams('job-1', 0, undefined), {
    id: 'job-1',
    confirmedUnknown: false,
    confirmedOriginalTarget: true,
  })
  assert.deepEqual(buildResumeConsentParams('job-1', 2, targetB), {
    id: 'job-1',
    confirmedUnknown: true,
    target: targetB,
    cleanRestart: true,
  })

  // A stale renderer refreshes without retrying against an unseen destination.
  const job = {
    id: 'job-paused',
    unknown: 0, controlVersion: 2,
    inputs: {
      projectId: 'proj-1',
      sourceRevisionId: 'src-1',
      sourceName: 'letter.pdf',
      schemaRevisionId: 'rev-1',
      strategy: 'ARTICLE' as const,
      mode: 'single' as const,
      target: targetA,
    },
  }
  let refreshed = 0
  await assert.rejects(resumeExtractionFlow({
    job,
    currentTarget: targetA,
    callResume: async () => { throw Error('connection_changed') },
    refresh: () => { refreshed += 1 },
  }), /connection_changed/)
  assert.equal(refreshed, 1)

  // A per-job selection can resume without changing global assignments or restarting.
  const selected = { ...job, unknown: 2, inputs: { ...job.inputs, selectionId: 'selection-b', target: targetB, reasoningTarget: targetA } }
  const savedOptions = {
    job: selected,
    currentTarget: targetA,
    callResume: async (params: unknown) => assert.deepEqual(params, {
      id: job.id, confirmedUnknown: true, confirmedOriginalTarget: true,
      expectedSelectionId: 'selection-b', expectedControlVersion: 2,
    }),
  }
  await assert.rejects(resumeExtractionFlow(savedOptions), /connection_changed/)
  await assert.rejects(resumeExtractionFlow({ ...savedOptions, resumeSaved: true, restart: true }), /connection_changed/)
  await assert.rejects(resumeExtractionFlow({ ...savedOptions, job, resumeSaved: true }), /connection_changed/)
  assert.equal(await resumeExtractionFlow({ ...savedOptions, resumeSaved: true }), true)

  // Direct resume succeeds cleanly when server confirms target matches.
  const directResumed = await resumeExtractionFlow({
    job,
    currentTarget: targetA,
    callResume: async params => {
      assert.deepEqual(params, { id: 'job-paused', confirmedUnknown: false, expectedControlVersion: 2 })
    },
    refresh: () => { refreshed += 1 },
  })
  assert.equal(directResumed, true)
  assert.equal(refreshed, 2)

  // MEDIUM #10: Switching rail view (chat -> history or schema) on the SAME document during prepareUse()/admit blocks Results takeover.
  const chatOrigin = { projectId: 'proj-A', documentId: 'doc-1', navGen: 7, view: 'chat' as const }
  assert.equal(shouldSelectAdmittedExtraction(chatOrigin, { ...chatOrigin }, 'job-new'), true)
  assert.equal(shouldSelectAdmittedExtraction(chatOrigin, { ...chatOrigin, view: 'history' }, 'job-new'), false)
  assert.equal(shouldSelectAdmittedExtraction(chatOrigin, { ...chatOrigin, view: 'schema' }, 'job-new'), false)
  assert.equal(shouldSelectAdmittedExtraction(chatOrigin, { ...chatOrigin, navGen: 8 }, 'job-new'), false)

  // MEDIUM #11: Blank template creation ONLY opens the template if the researcher stayed on the originating Project overview.
  const overviewOrigin = { projectId: 'proj-A', documentId: '', navGen: 2 }
  assert.equal(shouldOpenCreatedTemplate(overviewOrigin, { projectId: 'proj-A', documentId: '', navGen: 2 }, true), true)
  // Opened another document while creation ran -> MUST NOT hijack navigation!
  assert.equal(shouldOpenCreatedTemplate(overviewOrigin, { projectId: 'proj-A', documentId: 'doc-2', navGen: 3 }, true), false)
  // Switched to another project -> MUST NOT hijack navigation!
  assert.equal(shouldOpenCreatedTemplate(overviewOrigin, { projectId: 'proj-B', documentId: '', navGen: 3 }, true), false)
  // Navigated away and back (navGen advanced) -> MUST NOT override newer navigation!
  assert.equal(shouldOpenCreatedTemplate(overviewOrigin, { projectId: 'proj-A', documentId: '', navGen: 4 }, true), false)
  // No PDFs in project -> stays on project overview.
  assert.equal(shouldOpenCreatedTemplate(overviewOrigin, { projectId: 'proj-A', documentId: '', navGen: 2 }, false), false)
})
