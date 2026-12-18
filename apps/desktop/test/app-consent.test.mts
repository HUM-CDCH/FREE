import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Target } from '../src/connections.ts'
import type { Ticket } from '../ui/native.ts'
import type { Send } from '../ui/App.tsx'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

// Stub browser-only PDF.js and static asset imports pulled in transitively by App.tsx in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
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
  buildResumeConsentSend,
  consentState,
  isConnectionChangedError,
  navigateWithFlush,
  needsResumeConsent,
  pinSelectedTemplateId,
  quitWithFlush,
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
    { panel: 'chat', jobId: 'job-new' },
  )

  // Even a plain show('results') before refresh lands honors pendingAdmittedJobId over stale latestJobId.
  assert.deepEqual(
    resolveViewSelection('results', { latestJobId: 'job-old', pendingAdmittedJobId: 'job-new' }),
    { panel: 'chat', jobId: 'job-new' },
  )

  // Normal navigation to results without a fresh admission uses latestJobId (or stays on results panel when none).
  assert.deepEqual(
    resolveViewSelection('results', { latestJobId: 'job-old' }),
    { panel: 'chat', jobId: 'job-old' },
  )
  assert.deepEqual(
    resolveViewSelection('results', {}),
    { panel: 'results', jobId: undefined },
  )

  // Leaving results clears jobId and selects the requested panel.
  assert.deepEqual(
    resolveViewSelection('chat', { latestJobId: 'job-old', targetJobId: 'job-new' }),
    { panel: 'chat', jobId: undefined },
  )
  assert.deepEqual(
    resolveViewSelection('schema', { latestJobId: 'job-old' }),
    { panel: 'schema', jobId: undefined },
  )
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

test('admit consent pins destination and blocks confirmation if live extract target changes or expires', () => {
  const pinned = makeTarget({ id: 'conn-a', model: 'Model-A' })
  const other = makeTarget({ id: 'conn-b', model: 'Model-B' })
  const send: Send = { kind: 'admit', target: pinned, names: ['alpha.pdf', 'beta.pdf'], description: 'Entry', perform: async () => {} }

  const steady = consentState(send, { ...pinned }, undefined, false)
  assert.deepEqual(steady.target, pinned)
  assert.equal(steady.changed, false)
  assert.equal(steady.canSwitch, false)
  assert.equal(steady.canConfirm, true)

  const diverged = consentState(send, other, undefined, false)
  assert.deepEqual(diverged.target, pinned)
  assert.equal(diverged.changed, true)
  assert.equal(diverged.canConfirm, false)

  const expired = consentState(send, undefined, undefined, false)
  assert.equal(expired.changed, true)
  assert.equal(expired.canConfirm, false)
})

test('resume consent enforces preview/call destination identity, missing-session hiding, revert on mid-dialog change, and unknown-outcome gating', () => {
  const orig = makeTarget({ id: 'conn-orig', model: 'Model-Original' })
  const alt1 = makeTarget({ id: 'conn-alt1', model: 'Model-Current', baseUrl: 'http://127.0.0.1:38372/v1' })
  const alt2 = makeTarget({ id: 'conn-alt2', model: 'Model-MidDialog', baseUrl: 'http://127.0.0.1:38373/v1' })

  const paused: Send = { kind: 'resume', id: 'job-paused', target: orig, unknown: 0, names: ['doc.pdf'], description: 'Entry' }

  // Missing session (destination() returns undefined): switch option is hidden, keeping original stays allowed.
  const noSession = consentState(paused, undefined, undefined, false)
  assert.equal(noSession.canSwitch, false)
  assert.equal(noSession.changed, false)
  assert.equal(noSession.canConfirm, true)
  assert.deepEqual(noSession.target, orig)
  assert.equal(noSession.resumeTarget, undefined)

  // Different live destination: switch option is offered and preview matches exact resume target.
  const canSwitch = consentState(paused, alt1, undefined, false)
  assert.equal(canSwitch.canSwitch, true)
  assert.equal(canSwitch.resumeTarget, undefined)

  const switched = consentState(paused, alt1, { ...alt1 }, false)
  assert.deepEqual(switched.target, alt1)
  assert.deepEqual(switched.resumeTarget, alt1)
  assert.equal(switched.changed, false)
  assert.equal(switched.canConfirm, true)

  // Mid-dialog change after checking switch blocks stale target while keeping checkbox visible so user can uncheck to revert.
  const staleSwitch = consentState(paused, alt2, { ...alt1 }, false)
  assert.deepEqual(staleSwitch.target, alt1)
  assert.equal(staleSwitch.changed, true)
  assert.equal(staleSwitch.canConfirm, false)
  assert.equal(staleSwitch.canSwitch, true)

  const lostSessionSwitch = consentState(paused, undefined, { ...alt1 }, false)
  assert.equal(lostSessionSwitch.changed, true)
  assert.equal(lostSessionSwitch.canConfirm, false)
  assert.equal(lostSessionSwitch.canSwitch, true)

  // Unchecking reverts cleanly to the job's original destination.
  const reverted = consentState(paused, alt2, undefined, false)
  assert.deepEqual(reverted.target, orig)
  assert.equal(reverted.resumeTarget, undefined)
  assert.equal(reverted.changed, false)
  assert.equal(reverted.canConfirm, true)

  // Checking switch after mid-dialog change captures the live target (alt2) identically for preview and call.
  const freshSwitch = consentState(paused, alt2, { ...alt2 }, false)
  assert.deepEqual(freshSwitch.target, alt2)
  assert.deepEqual(freshSwitch.resumeTarget, alt2)
  assert.equal(freshSwitch.changed, false)
  assert.equal(freshSwitch.canConfirm, true)

  // Interrupted job with unknown calls requires explicit double-charge confirmation.
  const interrupted: Send = { kind: 'resume', id: 'job-int', target: orig, unknown: 2, names: ['doc.pdf'], description: 'Entry' }
  assert.equal(consentState(interrupted, alt1, undefined, false).canConfirm, false)
  assert.equal(consentState(interrupted, alt1, { ...alt1 }, false).canConfirm, false)
  assert.equal(consentState(interrupted, alt1, undefined, true).canConfirm, true)
  assert.equal(consentState(interrupted, alt2, { ...alt1 }, true).canConfirm, false)
})

test('needsResumeConsent gates ONLY when unknown > 0 or target changed/missing', () => {
  const orig = makeTarget({ id: 'conn-orig', model: 'Model-Original' })
  const other = makeTarget({ id: 'conn-other', model: 'Model-Other' })
  const makeJob = (unknown: number) => ({ unknown, inputs: { target: orig } }) as Parameters<typeof needsResumeConsent>[0]

  // Normal resume (unknown === 0, identical target): NO confirmation modal.
  assert.equal(needsResumeConsent(makeJob(0), { ...orig }), false)

  // Unknown provider outcome (unknown > 0): MUST confirm double-charge risk even when target matches.
  assert.equal(needsResumeConsent(makeJob(1), { ...orig }), true)
  assert.equal(needsResumeConsent(makeJob(3), other), true)

  // Changed or missing current target: MUST confirm or switch target even when unknown === 0.
  assert.equal(needsResumeConsent(makeJob(0), other), true)
  assert.equal(needsResumeConsent(makeJob(0), undefined), true)
})

test('bindDrop ignores drops while a dialog is open and stops receiving after unmount cleanup', async () => {
  let listener: ((files: Ticket[]) => void) | undefined
  const received: Ticket[][] = []
  let dialogOpen = false

  const cleanup = bindDrop(
    async (cb) => { listener = cb },
    (files) => received.push(files),
    () => dialogOpen,
  )

  assert.ok(listener)
  listener([{ ticket: 1, name: 'first.pdf' }])
  assert.deepEqual(received, [[{ ticket: 1, name: 'first.pdf' }]])

  // Drops while a confirmation or modal dialog is open must be ignored.
  dialogOpen = true
  listener([{ ticket: 2, name: 'during-dialog.pdf' }])
  assert.equal(received.length, 1)

  dialogOpen = false
  listener([{ ticket: 3, name: 'after-dialog.pdf' }])
  assert.equal(received.length, 2)

  // After Board unmounts (navigating to Home), stale channel callbacks must be ignored.
  cleanup()
  listener([{ ticket: 4, name: 'after-home.pdf' }])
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

test('App transitions cleanly from loading (data: undefined) to loaded WorkspaceState with zero hook-order errors', async () => {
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
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  let resolveState!: (value: unknown) => void
  const statePromise = new Promise(resolve => { resolveState = resolve })
  const ipcCalls: string[] = []
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string } = {}) => {
      if (cmd !== 'api') return null
      ipcCalls.push(String(args.method))
      if (args.method === 'archive') return { recovery: false, previous: false, restart: false }
      if (args.method === 'state') return statePromise
      if (args.method === 'hardware') return null
      return null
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
  const renderErrors: unknown[] = []
  try {
    // 1. Initial render with data === undefined shows loading state.
    await React.act(async () => {
      root.render(React.createElement(App))
    })
    assert.match(container.textContent ?? '', /Opening archive…/)
    assert.ok(ipcCalls.includes('archive'))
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
    assert.equal(renderErrors.length, 0)
    assert.doesNotMatch(container.textContent ?? '', /Opening archive…/)
    assert.match(container.textContent ?? '', /Local archive|Configure Codex|Create your first project|Projects/i)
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
})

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

test('Round 8 HIGH #3, MEDIUM #10 & #11: direct resume falls back to Consent on connection_changed, admission checks rail view, and blank template creation respects later navigation', async () => {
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

  // HIGH #3: Direct resume with stale renderer cache (cached current === A, server already reassigned to B -> rejects 'connection_changed')
  // MUST refresh workspace state and open the Consent dialog instead of bypassing confirmation or throwing.
  const job = {
    id: 'job-paused',
    unknown: 0,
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
  let consentOpened = 0
  let refreshed = 0
  const staleResumed = await resumeExtractionFlow({
    job,
    currentTarget: targetA,
    callResume: async () => { throw 'connection_changed' },
    openConsent: () => { consentOpened += 1 },
    refresh: () => { refreshed += 1 },
  })
  assert.equal(staleResumed, false)
  assert.equal(consentOpened, 1)
  assert.equal(refreshed, 1)

  // Direct resume succeeds cleanly when server confirms target matches.
  const directResumed = await resumeExtractionFlow({
    job,
    currentTarget: targetA,
    callResume: async params => {
      assert.deepEqual(params, { id: 'job-paused', confirmedUnknown: false })
    },
    openConsent: () => { consentOpened += 1 },
    refresh: () => { refreshed += 1 },
  })
  assert.equal(directResumed, true)
  assert.equal(consentOpened, 1)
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

test('Round 11 #7: buildResumeConsentSend preserves pinned rev-1 template metadata after rev-2 replaces rev-1 in state.schemas', () => {
  const pausedRev1Job = {
    id: 'job-paused-r1',
    documentId: 'doc-1',
    extractionSchemaId: 'schema-A',
    schemaRevisionNumber: 1,
    schemaRecordScope: 'records' as const,
    schemaRecordDescription: 'Rev 1 letter metadata',
    schemaName: 'Letters Template',
    state: 'paused' as const,
    intent: 'PAUSE' as const,
    version: 1,
    epoch: 1,
    unknown: 1,
    error: null,
    inputs: {
      projectId: 'proj-1',
      sourceRevisionId: 'src-1',
      sourceName: 'letter.pdf',
      schemaRevisionId: 'rev-1',
      strategy: 'CATALOG' as const,
      mode: 'single' as const,
      target: makeTarget(),
    },
  }
  // Head-only state.schemas now holds ONLY rev-2 (rev-1 was superseded).
  const headOnlySchemas = [
    {
      id: 'rev-2',
      extractionSchemaId: 'schema-A',
      revisionNumber: 2,
      approved: false,
      definition: { recordDescription: 'Rev 2 updated description', recordScope: 'document', schemaNodes: [] },
    },
  ]

  const send = buildResumeConsentSend(pausedRev1Job, headOnlySchemas)
  assert.equal(send.kind, 'resume')
  assert.equal(send.revision, 1)
  assert.equal(send.scope, 'records')
  assert.equal(send.description, 'Rev 1 letter metadata')
  assert.equal(send.schemaName, 'Letters Template')

  // Round 12 #14: Prefer the full 900-char matching revision description from state.schemas when present,
  // and preserve a full 900-char pinned summary description when superseded.
  const longDescription = `${'A'.repeat(550)} — SECOND HALF QUALIFIER ${'B'.repeat(320)}`
  assert.ok(longDescription.length > 850 && longDescription.length <= 1000)
  const matchingSchemas = [
    {
      id: 'rev-1',
      extractionSchemaId: 'schema-A',
      revisionNumber: 1,
      approved: false,
      definition: { recordDescription: longDescription, recordScope: 'records', schemaNodes: [] },
    },
  ]
  const sendWithMatching = buildResumeConsentSend(
    { ...pausedRev1Job, schemaRecordDescription: longDescription.slice(0, 500) },
    matchingSchemas,
  )
  assert.equal(sendWithMatching.description, longDescription)

  const sendSupersededLong = buildResumeConsentSend(
    { ...pausedRev1Job, schemaRecordDescription: longDescription },
    headOnlySchemas,
  )
  assert.equal(sendSupersededLong.description, longDescription)
})
