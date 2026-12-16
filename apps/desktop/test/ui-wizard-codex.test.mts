import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { models } from '../src/models.ts'
import type { ComponentInventory, Status } from '../src/preparation.ts'
import type { CodexCatalogResult } from '../src/transport.ts'
import type { WorkspaceState } from '../src/workspace.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { explain, Session } = await import('../ui/session.ts')
const {
  NewConnection,
  canSubmitConnection,
  codexCatalogMessage,
  fetchCodexModels,
  resolveCodexSelection,
  saveAndAssignConnection,
} = await import('../ui/Connections.tsx')
const {
  default: SetupWizard,
  fallbackInventory,
  initialWizardSelection,
  isWizardDismissDisabled,
  queueRowStatus,
  remainingQueueItems,
  resolveWizardOcrModel,
  showWizardOcrSelector,
  wizardDownloadItems,
  wizardMissingTotalBytes,
} = await import('../ui/SetupWizard.tsx')
const {
  default: Models,
  componentStatus,
  downloadButtonLabel,
  ocrEngineOptions,
} = await import('../ui/Models.tsx')
const { shouldAutoOpenWizard, syncOcrPreference } = await import('../ui/App.tsx')
const { default: Template } = await import('../ui/Template.tsx')

function makeInventory(overrides: Partial<Record<'layout' | 'surya' | 'ocr' | 'cuda', Partial<ComponentInventory>>> = {}): ComponentInventory[] {
  const cuda = overrides.cuda
    ? {
        kind: 'cuda' as const,
        repo: 'free/cuda-runtime',
        revision: 'a'.repeat(40),
        size: 100_000_000,
        expanded: 250_000_000,
        installed: false,
        partialBytes: 0,
        ...overrides.cuda,
      }
    : null
  const base = fallbackInventory(cuda ? {
    repo: cuda.repo,
    revision: cuda.revision,
    size: cuda.size,
    expanded: cuda.expanded ?? 250_000_000,
    installed: cuda.installed,
  } : null)
  return base.map(item => ({ ...item, ...(overrides[item.kind] ?? {}) }))
}

function makeWorkspace(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  const modelInventory = overrides.modelInventory ?? makeInventory()
  return {
    projects: [],
    projectId: undefined,
    jobs: [],
    active: false,
    connections: [],
    sessionMissing: [],
    preparation: null,
    cuda: null,
    modelInventory,
    preferences: {
      setupWizard: { completed: false, skipped: false },
      ocrModel: 'surya',
      wizardNeeded: true,
    },
    roles: { chat: undefined, schema: undefined, extract: undefined },
    sources: [],
    schemas: [],
    ...overrides,
  }
}

function renderWithSession(node: React.ReactElement, data: WorkspaceState = makeWorkspace(), busy = '') {
  return renderToStaticMarkup(
    React.createElement(Session.Provider, {
      value: {
        data,
        busy,
        error: '',
        notice: '',
        work: async () => true,
        connect: () => {},
      },
    }, node),
  )
}

test('Connections: Codex dropdown renders select without input, handles states, and switches back to manual input', () => {
  const readyCatalog: CodexCatalogResult = {
    status: 'ready',
    models: [
      { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', isDefault: true },
      { id: 'gpt-5-mini', label: 'gpt-5-mini', isDefault: false },
    ],
  }
  const htmlReady = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: readyCatalog },
      initialModel: 'gpt-5.2-codex',
    }),
  )
  assert.match(htmlReady, /<select[^>]*name="model"/)
  assert.match(htmlReady, /aria-label="Model"/)
  assert.doesNotMatch(htmlReady, /<input[^>]*name="model"/)
  assert.match(htmlReady, /GPT-5\.2 Codex \(gpt-5\.2-codex\)/)
  assert.match(htmlReady, /<option[^>]*value="gpt-5-mini"[^>]*>gpt-5-mini<\/option>/)
  assert.match(htmlReady, /<button[^>]*type="button"[^>]*>Refresh models<\/button>/)
  assert.doesNotMatch(htmlReady, /<button[^>]*type="submit"[^>]*disabled=""/)

  const stateChecks: Array<[Parameters<typeof codexCatalogMessage>[0], RegExp]> = [
    [{ phase: 'loading' }, /role="status"[^>]*>Checking available Codex models/],
    [{ phase: 'done', result: { status: 'not_installed', models: [] } }, /role="alert"[^>]*>Codex CLI was not found/],
    [{ phase: 'done', result: { status: 'unauthenticated', models: [] } }, /role="alert"[^>]*>Codex CLI is not signed in\. Run codex login/],
    [{ phase: 'done', result: { status: 'error', models: [] } }, /role="alert"[^>]*>Could not load Codex models/],
    [{ phase: 'done', result: { status: 'ready', models: [] } }, /role="status"[^>]*>No compatible Codex models/],
    [{ phase: 'error' }, /role="alert"[^>]*>Could not read available Codex models/],
  ]
  for (const [catalogState, pattern] of stateChecks) {
    const html = renderWithSession(
      React.createElement(NewConnection, {
        initialProvider: 'codex-cli',
        initialCatalog: catalogState,
        initialModel: '',
      }),
    )
    assert.match(html, pattern)
    assert.match(html, /<button[^>]*type="submit"[^>]*disabled=""/)
    assert.doesNotMatch(html, /<input[^>]*name="model"/)
  }

  for (const provider of ['openai', 'openai-compatible'] as const) {
    const htmlManual = renderWithSession(
      React.createElement(NewConnection, { initialProvider: provider }),
    )
    assert.match(htmlManual, /<input[^>]*name="model"/)
    assert.doesNotMatch(htmlManual, /<select[^>]*name="model"/)
    assert.doesNotMatch(htmlManual, /Refresh models/)
    assert.doesNotMatch(htmlManual, /<button[^>]*type="submit"[^>]*disabled=""/)
  }
})

test('Connections: controller helpers preserve selection on refresh, pick default, handle errors, and save/assign', async () => {
  const catalog: CodexCatalogResult = {
    status: 'ready',
    models: [
      { id: 'm1', label: 'Model One', isDefault: false },
      { id: 'm2', label: 'Model Two', isDefault: true },
    ],
  }
  assert.equal(resolveCodexSelection('', catalog), 'm2')
  assert.equal(resolveCodexSelection('m1', catalog), 'm1')
  assert.equal(resolveCodexSelection('removed', catalog), 'm2')
  assert.equal(resolveCodexSelection('', { status: 'ready', models: [{ id: 'm3', label: 'M3', isDefault: false }] }), 'm3')
  assert.equal(resolveCodexSelection('m1', { status: 'unauthenticated', models: [] }), '')

  const calls: Array<{ method: string; params: unknown }> = []
  const okInvoke = async <T>(method: string, params: object = {}) => {
    calls.push({ method, params })
    if (method === 'codexModels') return catalog as T
    if (method === 'addConnection') {
      return {
        id: 'conn-123',
        provider: 'codex-cli',
        model: (params as { model: string }).model,
        baseUrl: 'codex://local',
        credential: 'none',
        contextTokens: 128000,
        maxTokens: 8192,
      } as T
    }
    return null as T
  }

  const fetched = await fetchCodexModels(okInvoke, '')
  assert.deepEqual(calls[0], { method: 'codexModels', params: {} })
  assert.equal(fetched.model, 'm2')
  assert.equal(canSubmitConnection('codex-cli', fetched.state, fetched.model), true)
  assert.equal(canSubmitConnection('codex-cli', fetched.state, 'missing'), false)
  assert.equal(canSubmitConnection('openai', { phase: 'loading' }, ''), true)

  const target = await saveAndAssignConnection(okInvoke, { provider: 'codex-cli', model: 'm1' })
  assert.equal(target.id, 'conn-123')
  assert.deepEqual(calls.slice(1), [
    { method: 'addConnection', params: { provider: 'codex-cli', model: 'm1' } },
    { method: 'assign', params: { extract: 'conn-123' } },
  ])

  const failed = await fetchCodexModels(async () => { throw Error('ipc_down') }, 'm1')
  assert.deepEqual(failed, { state: { phase: 'error' }, model: '' })
  assert.equal(canSubmitConnection('codex-cli', failed.state, ''), false)
})

test('SetupWizard: defaults, download queue planning, retry filtering, and Step 1 / Step 2 rendering', () => {
  const fresh = makeInventory({ cuda: { installed: false } })
  const freshSel = initialWizardSelection(fresh, 'surya')
  assert.deepEqual(freshSel, { layout: true, surya: true, ocr: false, cuda: false })
  assert.equal(showWizardOcrSelector(freshSel, fresh), false)
  assert.equal(resolveWizardOcrModel(freshSel, fresh, 'granite_docling_v2_2b'), 'surya')

  const expectedItems = wizardDownloadItems(freshSel, fresh)
  assert.deepEqual(expectedItems, [
    { kind: 'layout', revision: models.layout.revision },
    { kind: 'surya', revision: models.surya.revision },
  ])
  const layoutSize = models.layout.files.reduce((s, f) => s + f.size, 0)
  const suryaSize = models.surya.files.reduce((s, f) => s + f.size, 0)
  assert.equal(wizardMissingTotalBytes(freshSel, fresh), layoutSize + suryaSize)

  // Both OCR models selected shows OCR picker and honors choice.
  const bothSel = { ...freshSel, ocr: true }
  assert.equal(showWizardOcrSelector(bothSel, fresh), true)
  assert.equal(resolveWizardOcrModel(bothSel, fresh, 'granite_docling_v2_2b'), 'granite_docling_v2_2b')

  // Granite already installed checks ocr and unchecks surya by default.
  const graniteInstalled = makeInventory({ layout: { installed: true }, ocr: { installed: true } })
  const granSel = initialWizardSelection(graniteInstalled, 'granite_docling_v2_2b')
  assert.deepEqual(granSel, { layout: false, surya: false, ocr: true, cuda: false })
  assert.deepEqual(wizardDownloadItems(granSel, graniteInstalled), [])

  // Step 1 markup without CUDA vs with CUDA and both OCRs selected.
  const step1NoCuda = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }),
    makeWorkspace({ modelInventory: makeInventory(), cuda: null }),
  )
  assert.match(step1NoCuda, /Layout Detection — Heron-101/)
  assert.match(step1NoCuda, /OCR — Surya 2/)
  assert.match(step1NoCuda, /OCR — Granite Docling v2 2B/)
  assert.doesNotMatch(step1NoCuda, /NVIDIA GPU Acceleration \(CUDA\)/)
  assert.match(step1NoCuda, /Hugging Face/)
  assert.match(step1NoCuda, /Skip for now/)
  assert.match(step1NoCuda, /Download selected/)

  const step1WithCudaAndBoth = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialStep: 'select',
      initialSelected: { surya: true, ocr: true },
    }),
    makeWorkspace({
      modelInventory: makeInventory({ cuda: { installed: false } }),
      cuda: { repo: 'free/cuda-runtime', revision: 'a'.repeat(40), size: 100_000_000, expanded: 250_000_000, installed: false },
    }),
  )
  assert.match(step1WithCudaAndBoth, /NVIDIA GPU Acceleration \(CUDA\)/)
  assert.match(step1WithCudaAndBoth, /aria-label="Default OCR engine"/)

  // Step 2 markup during CUDA post-download install.
  const cudaInstalling: Status = {
    kind: 'cuda',
    state: 'downloading',
    bytes: 100,
    total: 100,
    overallBytes: 400,
    overallTotal: 400,
    queue: [
      { kind: 'layout', state: 'ready', bytes: 300, total: 300 },
      { kind: 'cuda', state: 'downloading', bytes: 100, total: 100 },
    ],
  }
  const step2Cuda = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'progress' }),
    makeWorkspace({ preparation: cudaInstalling }),
  )
  assert.match(step2Cuda, /<progress[^>]*aria-label="Overall download progress"[^>]*value="400"[^>]*max="400"/)
  assert.match(step2Cuda, /Verifying and installing CUDA\. This can take several minutes\./)
  assert.match(step2Cuda, /Ready/)
  assert.match(step2Cuda, /Verifying &amp; installing…/)
  assert.match(step2Cuda, />Cancel</)

  // Step 2 Retry remaining filters out already-ready items.
  const cancelledPrep: Status = {
    kind: 'surya',
    state: 'cancelled',
    bytes: 10,
    total: 100,
    overallBytes: 310,
    overallTotal: 400,
    queue: [
      { kind: 'layout', state: 'ready', bytes: 300, total: 300 },
      { kind: 'surya', state: 'cancelled', bytes: 10, total: 100 },
      { kind: 'ocr', state: 'cancelled', bytes: 0, total: 200 },
    ],
  }
  assert.deepEqual(
    remainingQueueItems(cancelledPrep, fresh, []),
    [
      { kind: 'surya', revision: models.surya.revision },
      { kind: 'ocr', revision: models.ocr.revision },
    ],
  )
  assert.deepEqual(queueRowStatus({ kind: 'layout', state: 'pending', bytes: 0, total: 10 }), { label: 'Pending', tone: 'neutral' })
  assert.deepEqual(queueRowStatus({ kind: 'layout', state: 'failed', bytes: 0, total: 10 }), { label: 'Failed', tone: 'danger' })

  // Single-item cancelled/failed download without queue still yields that item for Retry remaining.
  assert.deepEqual(
    remainingQueueItems({ kind: 'surya', state: 'cancelled', bytes: 50, total: 100 }, fresh, []),
    [{ kind: 'surya', revision: models.surya.revision }],
  )
  assert.deepEqual(
    remainingQueueItems({ kind: 'cuda', state: 'failed', bytes: 10, total: 100 }, fresh, []),
    [{ kind: 'cuda', revision: 'a'.repeat(40) }],
  )
  assert.deepEqual(
    remainingQueueItems({ kind: 'surya', state: 'ready', bytes: 100, total: 100 }, fresh, []),
    [],
  )

  const step2Cancelled = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'progress' }),
    makeWorkspace({ preparation: cancelledPrep }),
  )
  assert.match(step2Cancelled, />Retry remaining</)
  assert.match(step2Cancelled, />Skip for now</)

  // While awaiting fresh state after starting a download, stale terminal preparation must not flash Done/Retry.
  const step2StartingStaleReady = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialStep: 'progress',
      initialStarting: true,
    }),
    makeWorkspace({
      preparation: {
        kind: 'layout',
        state: 'ready',
        bytes: 300,
        total: 300,
        overallBytes: 300,
        overallTotal: 300,
        queue: [{ kind: 'layout', state: 'ready', bytes: 300, total: 300 }],
      },
    }),
  )
  assert.match(step2StartingStaleReady, /Starting download…/)
  assert.match(step2StartingStaleReady, /<progress[^>]*value="0"/)
  assert.doesNotMatch(step2StartingStaleReady, /All selected components downloaded and verified/)
  assert.doesNotMatch(step2StartingStaleReady, />Done</)
  assert.doesNotMatch(step2StartingStaleReady, />Retry remaining</)

  // dismissDisabled covers downloading, starting, and in-flight busy work.
  assert.equal(isWizardDismissDisabled(true, false, ''), true)
  assert.equal(isWizardDismissDisabled(false, true, ''), true)
  assert.equal(isWizardDismissDisabled(false, false, 'Saving preferences…'), true)
  assert.equal(isWizardDismissDisabled(false, false, ''), false)

  const step1Busy = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }),
    makeWorkspace(),
    'Saving preferences…',
  )
  assert.match(step1Busy, /<button[^>]*disabled=""[^>]*>Close</)
  assert.match(step1Busy, /<button[^>]*disabled=""[^>]*>Skip for now</)
  assert.match(step1Busy, /<button[^>]*disabled=""[^>]*>Download selected</)

  const step2Ready = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'progress' }),
    makeWorkspace({
      preparation: {
        kind: 'surya',
        state: 'ready',
        bytes: 100,
        total: 100,
        overallBytes: 100,
        overallTotal: 100,
        queue: [{ kind: 'surya', state: 'ready', bytes: 100, total: 100 }],
      },
    }),
  )
  assert.match(step2Ready, />Done</)
})

test('Models: renders all cards, statuses, active OCR selector, confirmation, verify, remove, and wizard launch', () => {
  const inv = makeInventory({
    layout: { installed: true, partialBytes: 306_817_853 },
    surya: { installed: false, partialBytes: 2_500_000 },
    ocr: { installed: false, partialBytes: 0 },
    cuda: { installed: false, partialBytes: 0 },
  })
  assert.equal(componentStatus(inv[0], null).label, 'Installed')
  assert.match(componentStatus(inv[1], null).label, /^Partial \(2\.5 MB\)$/)
  assert.equal(componentStatus(inv[2], null).label, 'Not installed')
  assert.equal(downloadButtonLabel(inv[1]), 'Resume OCR · Surya 2')
  assert.equal(downloadButtonLabel(inv[2]), 'Download OCR · Granite Docling v2 2B')

  const opts = ocrEngineOptions(inv)
  assert.deepEqual(opts, [
    { id: 'surya', label: 'Surya 2 (not downloaded)', installed: false },
    { id: 'granite_docling_v2_2b', label: 'Granite Docling v2 2B (not downloaded)', installed: false },
  ])

  const html = renderWithSession(
    React.createElement(Models, {
      onOpenWizard: () => {},
      initialConfirm: { kind: 'surya', revision: models.surya.revision },
      initialRemoving: 'layout',
      initialVerification: { layout: 'valid' },
    }),
    makeWorkspace({ modelInventory: inv }),
  )
  assert.match(html, /Layout · Heron-101/)
  assert.match(html, /OCR · Surya 2/)
  assert.match(html, /OCR · Granite Docling v2 2B/)
  assert.match(html, /CUDA/)
  assert.match(html, /Open setup wizard/)
  assert.match(html, /aria-label="Active OCR engine"/)
  assert.match(html, /Surya 2 \(not downloaded\)/)
  assert.match(html, /datalab-to\/surya-ocr-2/)
  assert.match(html, new RegExp(models.surya.revision))
  const suryaBytes = models.surya.files.reduce((s, f) => s + f.size, 0).toLocaleString('en-US')
  assert.match(html, new RegExp(suryaBytes + ' bytes'))
  assert.match(html, /Confirm download/)
  assert.match(html, /Confirm removal/)
  assert.match(html, /Verification passed/)

  const cudaActiveHtml = renderWithSession(
    React.createElement(Models, {
      initialVerification: { layout: 'invalid' },
    }),
    makeWorkspace({
      modelInventory: makeInventory({ layout: { installed: true }, cuda: { installed: false } }),
      preparation: { kind: 'cuda', state: 'downloading', bytes: 100_000_000, total: 100_000_000 },
    }),
  )
  assert.match(cudaActiveHtml, /Verifying and installing CUDA\. This can take several minutes\./)
  assert.match(cudaActiveHtml, /<progress[^>]*aria-label="Download CUDA"/)
  assert.match(cudaActiveHtml, /Cancel download/)
  assert.match(cudaActiveHtml, /Verification failed\. Remove and download again\./)
})

test('App, Template, and session helpers handle wizard auto-open, OCR preference sync, and ocr_missing message', () => {
  assert.equal(
    shouldAutoOpenWizard(makeWorkspace(), { recovery: false, previous: false, restart: false }, false),
    true,
  )
  assert.equal(
    shouldAutoOpenWizard(makeWorkspace(), { recovery: true, previous: false, restart: false }, false),
    false,
  )
  assert.equal(
    shouldAutoOpenWizard(makeWorkspace(), { recovery: false, previous: false, restart: true }, false),
    false,
  )
  assert.equal(
    shouldAutoOpenWizard(makeWorkspace(), { recovery: false, previous: false, restart: false }, true),
    false,
  )
  assert.equal(
    shouldAutoOpenWizard(
      makeWorkspace({ preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', wizardNeeded: false } }),
      { recovery: false, previous: false, restart: false },
      false,
    ),
    false,
  )

  // Local change stays when preference did not change; external preference update syncs Board's state.
  assert.deepEqual(syncOcrPreference('granite_docling_v2_2b', 'surya', 'surya'), {
    ocrModel: 'granite_docling_v2_2b',
    prefOcr: 'surya',
  })
  assert.deepEqual(syncOcrPreference('surya', 'surya', 'granite_docling_v2_2b'), {
    ocrModel: 'granite_docling_v2_2b',
    prefOcr: 'granite_docling_v2_2b',
  })

  // Template passes active ocrModel on Read with OCR.
  let reprocessArgs: unknown[] = []
  const templateHtml = renderWithSession(
    React.createElement(Template, {
      source: {
        id: 'src-1',
        documentId: 'doc-1',
        projectId: 'proj-1',
        name: 'scan.pdf',
        generation: 1,
        sha256: 'a'.repeat(64),
        digest: 'b'.repeat(64),
        info: { incompletePages: [2], ocr: null },
      },
      select: () => {},
      create: () => {},
      edit: () => {},
      chat: () => {},
      approve: () => null,
      admit: () => {},
      reprocess: (...args: unknown[]) => { reprocessArgs = args },
      unavailable: () => false,
    }),
    makeWorkspace({
      preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', wizardNeeded: false },
    }),
  )
  assert.match(templateHtml, /Incomplete pages: 2/)
  assert.match(templateHtml, /Surya 2/)
  assert.match(templateHtml, /Read with OCR/)
  assert.equal(reprocessArgs.length, 0)

  assert.equal(explain(Error('ocr_missing')), 'Download the selected OCR model in PDF models or turn off local OCR.')
})
