import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { createSelectionChannel } from '../../studio/src/selectionChannel'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'
import type { Page } from '../src/reviews.ts'
import type { ReviewFlushHandle } from '../ui/Review.tsx'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { hasOpenJob, Session } = await import('../ui/session.ts')
const { navigateWithFlush, workflowActionsState } = await import('../ui/App.tsx')
const { flushInspectorBeforeExit } = await import('../ui/Inspector.tsx')
const { pendingExtractSource } = await import('../ui/Project.tsx')
const {
  default: Review,
  activeEdit,
  isHistoricalCut,
  keepLoadedPage,
  reduceEditor,
  resolveDisplayProvenance,
  revealProposalDisplayState,
  visibleProposedChange,
} = await import('../ui/Review.tsx')

const makeJob = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  id: 'job-1',
  documentId: 'doc-1',
  state: 'complete',
  intent: 'RUN',
  version: 1,
  epoch: 1,
  unknown: 0,
  error: null,
  inputs: {
    projectId: 'proj-1',
    sourceRevisionId: 'src-1',
    schemaRevisionId: 'schema-1',
    sourceName: 'catalog.pdf',
    strategy: 'CATALOG',
    mode: 'single',
    target: {
      id: 'conn-1',
      provider: 'codex-cli',
      model: 'gpt-6.3-astra',
      baseUrl: 'codex://local',
      credential: 'none',
      contextTokens: 128000,
      maxTokens: 8192,
    },
  },
  ...overrides,
})

test('hasOpenJob and workflowActionsState share one non-terminal admission guard and allow single-doc runs before approval', () => {
  for (const state of ['queued', 'running', 'paused', 'failed', 'interrupted'] as const) {
    const open = [makeJob({ state, intent: state === 'paused' ? 'PAUSE' : 'RUN' })]
    assert.equal(hasOpenJob(open, 'src-1'), true, state)
    assert.equal(hasOpenJob(open, 'src-other'), false, state)

    const draft = workflowActionsState({
      schema: { id: 'schema-1', approved: false, definition: {} } as WorkspaceState['schemas'][number],
      sourceId: 'src-1',
      jobs: open,
    })
    assert.equal(draft.showRun, false, `draft blocked when ${state}`)

    const approved = workflowActionsState({
      schema: { id: 'schema-1', approved: true, definition: {} } as WorkspaceState['schemas'][number],
      sourceId: 'src-1',
      jobs: open,
    })
    assert.equal(approved.showRun, false, `approved blocked when ${state}`)
  }

  // Draft schema with no open job can run extraction directly (P1 single-doc extraction before approval).
  const draftReady = workflowActionsState({
    schema: { id: 'schema-1', approved: false, definition: {} } as WorkspaceState['schemas'][number],
    sourceId: 'src-1',
    jobs: [],
  })
  assert.equal(draftReady.showRun, true)
  assert.equal(draftReady.showRerun, false)

  // Completed job on same revision transitions to re-run.
  const draftRerun = workflowActionsState({
    schema: { id: 'schema-1', approved: false, definition: {} } as WorkspaceState['schemas'][number],
    sourceId: 'src-1',
    jobs: [makeJob({ state: 'complete' })],
  })
  assert.equal(draftRerun.showRun, false)
  assert.equal(draftRerun.showRerun, true)

  for (const state of ['complete', 'stopped'] as const) {
    const ended = [makeJob({ state, intent: state === 'stopped' ? 'STOP' : 'RUN' })]
    assert.equal(hasOpenJob(ended, 'src-1'), false, state)
  }
})

test('pendingExtractSource targets the first unextracted, stale-source, or stale-schema PDF', () => {
  const sources = [
    { id: 'src-1', documentId: 'doc-1', name: 'a.pdf' },
    { id: 'src-2', documentId: 'doc-2', name: 'b.pdf' },
  ] as WorkspaceState['sources']
  const schemas = [{ id: 'schema-2', approved: true, definition: {} }] as WorkspaceState['schemas']

  // doc-1 completed with current schema; doc-2 has no job yet -> picks src-2.
  const firstPending = pendingExtractSource({
    sources,
    schemas,
    jobs: [makeJob({ documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } })],
  }, 'src-1')
  assert.equal(firstPending?.id, 'src-2')

  // doc-1 has only an older schema revision completed -> picks src-1.
  const staleSchema = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-1' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-2')
  assert.equal(staleSchema?.id, 'src-1')

  // doc-1 blocked by a paused/failed job is skipped in favor of unblocked doc-2.
  const skipsBlocked = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'paused', intent: 'PAUSE', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-1')
  assert.equal(skipsBlocked?.id, 'src-2')

  // When every source is up to date, falls back to activeDocumentId (by stable documentId or source revision id).
  const allDone = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'doc-2')
  assert.equal(allDone?.id, 'src-2')

  // When every source (including activeDocumentId) has an open job, returns undefined.
  const allBlocked = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'paused', intent: 'PAUSE', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'failed', intent: 'RUN', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-2')
  assert.equal(allBlocked, undefined)
})

test('Review cell editor state is scoped to the active key and never bleeds across selection changes', () => {
  let state = reduceEditor(undefined, { key: 'val-1#["year"]', open: true })
  assert.equal(activeEdit(state, 'val-1#["year"]'), true)
  assert.equal(activeEdit(state, 'val-2#["year"]'), false)

  // Typing preserves the draft across remounts or failed saves on the same cell.
  state = reduceEditor(state, { key: 'val-1#["year"]', draft: '1892' })
  assert.equal(state?.draft, '1892')
  state = reduceEditor(state, { key: 'val-1#["year"]', open: true })
  assert.equal(state?.draft, '1892')

  // Programmatic selection change to another key immediately hides the stale draft.
  assert.equal(activeEdit(state, 'val-1#["id"]'), false)
  state = reduceEditor(state, { key: 'val-1#["id"]', open: true })
  assert.equal(state?.draft, undefined)

  // Closing clears editor state completely.
  state = reduceEditor(state, { key: 'val-1#["id"]', open: false })
  assert.equal(state, undefined)
})

test('keepLoadedPage retains the current results page during version polling and transient poll errors', () => {
  const query = {}
  const v1 = { version: 1, revision: 0, values: [], remaining: 1, finalized: false } as Page
  const v2 = { version: 2, revision: 0, values: [], remaining: 0, finalized: false } as Page

  const initial = keepLoadedPage(undefined, 'job-1', query, v1)
  assert.equal(initial?.page, v1)
  assert.equal(initial?.failed, false)

  // Transient poll failure for same job & query preserves the mounted page AND flags failed refresh for Retry.
  const afterError = keepLoadedPage(initial, 'job-1', query, undefined)
  assert.equal(afterError?.page, v1)
  assert.equal(afterError?.failed, true)

  // New version replaces page cleanly and clears the failed flag.
  const updated = keepLoadedPage(afterError, 'job-1', query, v2)
  assert.equal(updated?.page, v2)
  assert.equal(updated?.failed, false)

  // Switching to a different query or job clears stale page on failure.
  const otherQuery = { version: 1 }
  const switched = keepLoadedPage(updated, 'job-1', otherQuery, undefined)
  assert.equal(switched?.page, undefined)
  assert.equal(switched?.failed, true)
  assert.equal(switched?.query, otherQuery)
})

test('Review historical cut detection hides live proposed chat correction overlays on read-only snapshots', () => {
  assert.equal(isHistoricalCut({}), false)
  assert.equal(isHistoricalCut({ version: 1 }), true)
  assert.equal(isHistoricalCut({ version: 2, revision: 1 }), true)
  assert.equal(isHistoricalCut({ revision: 0 }), true)

  const change = {
    valueId: 'v1',
    label: 'Record 1 · title',
    action: 'EDITED' as const,
    current: 'Old',
    value: 'New',
    expectedRevision: 0,
    reason: 'fix typo',
  }
  const proposed = {
    key: 1,
    extractionId: 'job-1',
    changes: new Map([['v1', change]]),
  }

  // Live latest snapshot shows the proposed change overlay.
  assert.deepEqual(
    visibleProposedChange(proposed, { jobId: 'job-1', pageVersion: 2, jobVersion: 2, history: false }, 'v1'),
    change,
  )
  // Opening an earlier checkpoint or decision revision read-only MUST suppress live overlays.
  assert.equal(
    visibleProposedChange(proposed, { jobId: 'job-1', pageVersion: 2, jobVersion: 2, history: true }, 'v1'),
    null,
  )
  assert.equal(
    visibleProposedChange(proposed, { jobId: 'job-1', pageVersion: 1, jobVersion: 2, history: false }, 'v1'),
    null,
  )
  // Proposals for a different extraction never overlay this job.
  assert.equal(
    visibleProposedChange(proposed, { jobId: 'job-2', pageVersion: 2, jobVersion: 2, history: false }, 'v1'),
    null,
  )
})

test('MEDIUM #14: revealProposalDisplayState exits focus mode, clears filters, and expands collapsed records with proposed changes (ADR 0035)', () => {
  const change = {
    valueId: 'v-r2',
    label: 'Record 2 · year',
    action: 'EDITED' as const,
    current: 1840,
    value: 1854,
    expectedRevision: 0,
    reason: 'typo',
  }
  const proposed = {
    key: 7,
    extractionId: 'job-1',
    changes: new Map([['v-r2', change]]),
  }
  const records = [
    { key: 'rec-1', rows: [{ key: 'v-r1' }] },
    { key: 'rec-2', rows: [{ key: 'v-r2' }] },
    { key: 'rec-3', rows: [{ key: 'v-r3' }] },
  ]
  const closed = new Set(['rec-1', 'rec-2', 'rec-3'])

  // First arrival on live snapshot: exits focus mode, resets filter to 'all', expands rec-2 while leaving unrelated rec-1/rec-3 collapsed.
  const revealed = revealProposalDisplayState({
    proposed,
    revealedProposalKey: null,
    jobId: 'job-1',
    pageVersion: 2,
    jobVersion: 2,
    history: false,
    records,
    closed,
  })
  assert.equal(revealed.shouldReveal, true)
  assert.equal(revealed.nextRevealedKey, 7)
  assert.equal(revealed.nextFocus, false)
  assert.equal(revealed.nextFilter, 'all')
  assert.deepEqual([...(revealed.nextClosed ?? [])].sort(), ['rec-1', 'rec-3'])

  // Same proposal key does not re-trigger once revealed (researcher can re-filter or re-enter focus freely).
  const alreadyRevealed = revealProposalDisplayState({
    proposed,
    revealedProposalKey: 7,
    jobId: 'job-1',
    pageVersion: 2,
    jobVersion: 2,
    history: false,
    records,
    closed,
  })
  assert.equal(alreadyRevealed.shouldReveal, false)

  // Historical read-only cut NEVER reveals live proposed changes.
  const historical = revealProposalDisplayState({
    proposed,
    revealedProposalKey: null,
    jobId: 'job-1',
    pageVersion: 2,
    jobVersion: 2,
    history: true,
    records,
    closed,
  })
  assert.equal(historical.shouldReveal, false)
})

test('Round 3 HIGH #4 + MEDIUM #16 + LOW #19: Review enforces bounded flex scroll layout with pinned Export, reports displayedSnapshot, and defers proposal scroll until visible', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  const pageV1: Page = {
    version: 1,
    revision: 0,
    remaining: 1,
    finalized: false,
    values: [{
      id: 'val-1',
      recordId: 'rec-1',
      recordLabel: 'Record 1',
      path: ['title'],
      node: { id: 'f-title', name: 'title', type: 'string' },
      value: 'Old Title',
      processing: 'saved',
      status: 'PENDING',
      evidence: [],
      correction: null,
    }] as unknown as Page['values'],
  }

  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string } = {}) => {
      if (cmd === 'api' && args.method === 'review') return pageV1
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const selection = createSelectionChannel()
  const snapshots: Array<{ jobId: string; version: number; failed: boolean } | null> = []
  const scrollCalls: unknown[] = []
  const job = makeJob({ id: 'job-1', version: 1 })
  const proposed = {
    key: 42,
    extractionId: 'job-1',
    changes: new Map([['val-1', {
      valueId: 'val-1',
      label: 'Record 1 · title',
      action: 'EDITED' as const,
      current: 'Old Title',
      value: 'New Title',
      expectedRevision: 0,
      reason: 'fix typo',
    }]]),
  }
  const sessionValue = {
    data: {
      projects: [], projectSources: [], projectId: 'proj-1', jobs: [job], active: false,
      connections: [], sessionMissing: [], preparation: null, cuda: null, codexRuntime: null,
      modelInventory: [], preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya' as const, ocrModelChosen: true, wizardNeeded: false },
      roles: {}, sources: [], schemas: [], extractionSchemas: [],
    },
    busy: '',
    error: '',
    notice: '',
    work: async () => true,
    connect: () => {},
  }

  const renderReview = (visible: boolean, nextProposed: typeof proposed | null) =>
    React.createElement(
      Session.Provider,
      { value: sessionValue },
      React.createElement(Review, {
        job,
        mark: () => {},
        selection,
        proposed: nextProposed,
        visible,
        onDisplayedSnapshot: snap => snapshots.push(snap),
      }),
    )

  try {
    // 1. Mount Review hidden (e.g. while researcher is on Chat tab) and deliver a live proposal.
    await React.act(async () => {
      root.render(renderReview(false, null))
      await Promise.resolve()
    })
    await React.act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
    })

    // HIGH #4: Root uses bounded flex column layout; inner review list is flex-1 overflow-y-auto; Export bar is shrink-0.
    const rootPanel = container.querySelector('[data-results-panel]') as HTMLElement | null
    assert.ok(rootPanel)
    assert.match(rootPanel.className, /\bflex\b/)
    assert.match(rootPanel.className, /\bh-full\b/)
    assert.match(rootPanel.className, /\bmin-h-0\b/)
    assert.match(rootPanel.className, /\bflex-col\b/)
    const scrollRegion = container.querySelector('[aria-label="Review values"]') as HTMLElement | null
    assert.ok(scrollRegion)
    assert.match(scrollRegion.className, /\bmin-h-0\b/)
    assert.match(scrollRegion.className, /\bflex-1\b/)
    assert.match(scrollRegion.className, /\boverflow-y-auto\b/)
    const exportBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Export')
    assert.ok(exportBtn)
    assert.match(exportBtn.parentElement?.className ?? '', /\bshrink-0\b/)

    // MEDIUM #16: onDisplayedSnapshot reports exact displayed version & refresh status.
    assert.deepEqual(snapshots.at(-1), { jobId: 'job-1', version: 1, failed: false })

    // Wire bounding rects & scrollTo spy on the scroll region and value row.
    scrollRegion.scrollTo = ((opts: unknown) => { scrollCalls.push(opts) }) as typeof scrollRegion.scrollTo
    scrollRegion.getBoundingClientRect = () => ({ top: 0, bottom: 200, left: 0, right: 300, width: 300, height: 200, x: 0, y: 0, toJSON: () => ({}) })
    const valueRow = container.querySelector('[data-result-key="val-1"]') as HTMLElement | null
    assert.ok(valueRow)
    valueRow.getBoundingClientRect = () => ({ top: 500, bottom: 540, left: 0, right: 300, width: 300, height: 40, x: 0, y: 500, toJSON: () => ({}) })

    // 2. LOW #19: Proposal arrives while Results is hidden (visible=false) -> MUST NOT prematurely consume scroll.
    await React.act(async () => {
      root.render(renderReview(false, proposed))
    })
    assert.equal(scrollCalls.length, 0)

    // 3. When Results becomes visible (visible=true), proposal scrolls into view once.
    await React.act(async () => {
      root.render(renderReview(true, proposed))
    })
    assert.equal(scrollCalls.length, 1)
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
      getComputedStyle: savedGlobals.getComputedStyle,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Round 4 MEDIUM #16: resolveDisplayProvenance uses historical page.provenance and page.version instead of live job head', () => {
  const resumedJob = makeJob({
    version: 2,
    inputs: {
      ...makeJob().inputs,
      strategy: 'ARTICLE',
      target: {
        ...makeJob().inputs.target,
        model: 'model-B',
        baseUrl: 'https://provider-b.example/v1',
      },
    },
  })
  const historicalPageV1 = {
    version: 1,
    provenance: {
      model: 'model-A',
      provider: 'openai',
      baseUrl: 'https://provider-a.example/v1',
      strategy: 'CATALOG' as const,
      schemaRevisionId: 'schema-1',
    },
  }
  assert.deepEqual(resolveDisplayProvenance(resumedJob, historicalPageV1), {
    model: 'model-A',
    baseUrl: 'https://provider-a.example/v1',
    strategy: 'CATALOG',
    version: 1,
  })
  // Falls back cleanly to job inputs when provenance is absent, still using page.version.
  assert.deepEqual(resolveDisplayProvenance(resumedJob, { version: 1 }), {
    model: 'model-B',
    baseUrl: 'https://provider-b.example/v1',
    strategy: 'ARTICLE',
    version: 1,
  })
})

test('Round 11 #9: manual Review save in flight delays navigation until settled and aborts navigation on save failure', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  const pageV1: Page = {
    version: 1,
    revision: 0,
    remaining: 1,
    finalized: false,
    values: [{
      id: 'val-1',
      recordId: 'rec-1',
      recordLabel: 'Record 1',
      path: ['title'],
      node: { id: 'f-title', name: 'title', type: 'string' },
      value: 'Old Title',
      processing: 'saved',
      status: 'PENDING',
      evidence: [],
      correction: null,
    }] as unknown as Page['values'],
  }
  const pageV1Saved: Page = { ...pageV1, revision: 1, remaining: 0 }

  let decideGate = Promise.withResolvers<Page>()
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string } = {}) => {
      if (cmd === 'api' && args.method === 'review') return pageV1
      if (cmd === 'api' && args.method === 'decide') return decideGate.promise
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const selection = createSelectionChannel()
  const job = makeJob({ id: 'job-r11-9', version: 1 })
  let reviewHandle: ReviewFlushHandle | null = null
  const cleanSchema = {
    snapshot: () => ({ view: 'editing' as const, input: null, draft: null, save: null, useBlockedReason: null }),
    prepareUse: async () => { throw new Error('unused') },
    flush: async () => null,
  } as unknown as Parameters<typeof flushInspectorBeforeExit>[0]

  try {
    await React.act(async () => {
      root.render(React.createElement(
        Session.Provider,
        { value: { data: {} as unknown as WorkspaceState, busy: '', error: '', notice: '', work: () => {}, connect: () => {}, refresh: () => {} } },
        React.createElement(Review, {
          job,
          mark: () => {},
          selection,
          visible: true,
          onRegisterFlush: handle => { reviewHandle = handle },
        }),
      ))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.ok(reviewHandle, 'Review must register its flush handle')

    // (a) Trigger a manual Approve decision (delayed by screening), attempt navigation, then fail the save:
    //     navigation MUST abort and Review MUST stay mounted with its error alert visible.
    const approveBtn = [...container.querySelectorAll('button')].find(b => /approve/i.test(b.textContent ?? ''))
    assert.ok(approveBtn, 'Approve button must be rendered')
    await React.act(async () => {
      approveBtn!.click()
    })
    assert.equal(reviewHandle!.hasPending(), true)

    let navigated = false
    const navAttempt1 = navigateWithFlush(
      () => flushInspectorBeforeExit(cleanSchema, null, null, reviewHandle),
      () => { navigated = true },
    )
    await Promise.resolve()
    assert.equal(navigated, false, 'navigation must wait for in-flight manual Review save')

    await React.act(async () => {
      decideGate.reject('secret_in_message')
      await assert.rejects(() => navAttempt1, /API key/i)
    })
    assert.equal(navigated, false, 'failed manual save MUST abort navigation')
    const alertEl = container.querySelector('[role="alert"]')
    assert.ok(alertEl && /API key/i.test(alertEl.textContent ?? ''), 'Review error banner must remain visible')

    // Dismissing the error banner clears the pending failure so the researcher can consciously proceed.
    const dismissBtn = [...container.querySelectorAll('button')].find(b => /dismiss/i.test(b.textContent ?? ''))
    assert.ok(dismissBtn)
    await React.act(async () => {
      dismissBtn!.click()
    })
    assert.equal(reviewHandle!.hasPending(), false)

    // (b) Trigger a manual Approve decision that succeeds: navigation MUST wait until the save settles, then proceed.
    decideGate = Promise.withResolvers<Page>()
    await React.act(async () => {
      approveBtn!.click()
    })
    let navigatedAfterSave = false
    const navAttempt2 = navigateWithFlush(
      () => flushInspectorBeforeExit(cleanSchema, null, null, reviewHandle),
      () => { navigatedAfterSave = true },
    )
    await Promise.resolve()
    assert.equal(navigatedAfterSave, false, 'navigation must not proceed before decide resolves')
    await React.act(async () => {
      decideGate.resolve(pageV1Saved)
      await navAttempt2
    })
    assert.equal(navigatedAfterSave, true, 'navigation proceeds once manual save settles cleanly')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      getComputedStyle: savedGlobals.getComputedStyle,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Round 14 #11: locking Review (prop or imperative setLocked) blocks manual decisions during in-flight admission', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as {
    JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & typeof globalThis }
  }
  const { createRoot } = await import('react-dom/client')
  const { Session } = await import('../ui/session.ts')
  const { createSelectionChannel } = await import('../../studio/src/selectionChannel')

  let decideCalls = 0
  const pageV1: Page = {
    version: 1,
    revision: 0,
    remaining: 1,
    finalized: false,
    values: [
      {
        id: 'val-lock',
        recordId: 'rec-1',
        fieldId: 'f-year',
        path: ['records', 0, 'year'],
        node: { id: 'f-year', name: 'year', type: 'integer' },
        modelValue: 1854,
        evidence: [],
        processing: 'saved',
        correction: null,
        disagreement: null,
        approvedCells: [],
        editedCells: [],
      } as unknown as Page['values'][number],
    ],
    evidence: {},
  }

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window as unknown as Window & Record<string, unknown>
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string } = {}) => {
      if (cmd === 'api' && args.method === 'review') return pageV1
      if (cmd === 'api' && args.method === 'decide') {
        decideCalls += 1
        return { ...pageV1, revision: 1 }
      }
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const selection = createSelectionChannel()
  const job = makeJob({ id: 'job-r14-11', version: 1 })
  let reviewHandle: ReviewFlushHandle | null = null

  const renderWithLocked = (locked: boolean) =>
    React.createElement(
      Session.Provider,
      { value: { data: {} as unknown as WorkspaceState, busy: '', error: '', notice: '', work: () => {}, connect: () => {}, refresh: () => {} } },
      React.createElement(Review, {
        job,
        mark: () => {},
        selection,
        visible: true,
        locked,
        onRegisterFlush: handle => { reviewHandle = handle },
      }),
    )

  try {
    await React.act(async () => {
      root.render(renderWithLocked(false))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.ok(reviewHandle?.setLocked, 'Review flush handle must expose setLocked')

    // 1. Synchronous imperative lock (before React re-renders) blocks manual Approve click immediately.
    const approveBeforeLock = [...container.querySelectorAll('button')].find(b => /approve/i.test(b.textContent ?? ''))
    assert.ok(approveBeforeLock)
    await React.act(async () => {
      reviewHandle!.setLocked!(true)
      approveBeforeLock!.click()
      await Promise.resolve()
    })
    assert.equal(decideCalls, 0, 'imperative setLocked(true) must block decide IPC immediately')
    const exportWhileLocked = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Export')
    assert.equal(exportWhileLocked?.disabled, true)

    // 2. Unlocking imperative lock + passing locked={true} prop also blocks decisions.
    await React.act(async () => {
      reviewHandle!.setLocked!(false)
      root.render(renderWithLocked(true))
    })
    const approveWhilePropLocked = [...container.querySelectorAll('button')].find(b => /approve/i.test(b.textContent ?? ''))
    assert.ok(!approveWhilePropLocked || approveWhilePropLocked.disabled, 'Approve must be disabled or hidden while locked={true}')
    assert.equal(decideCalls, 0)

    // 3. Unlocking prop restores normal manual Approve behavior.
    await React.act(async () => {
      root.render(renderWithLocked(false))
    })
    const approveUnlocked = [...container.querySelectorAll('button')].find(b => /approve/i.test(b.textContent ?? ''))
    assert.ok(approveUnlocked && !approveUnlocked.disabled)
    await React.act(async () => {
      approveUnlocked!.click()
      await Promise.resolve()
    })
    assert.equal(decideCalls, 1)
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      getComputedStyle: savedGlobals.getComputedStyle,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})
