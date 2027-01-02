import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import { GIB, recommend, type HardwareReport } from '../src/hardware.ts'
import { models } from '../src/models.ts'
import { rapidocrVersion } from '../src/rapidocr.ts'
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

const { destination, effectiveRoleSource, effectiveRoleTarget, explain, isCodexRuntimeUsable, isCodexTargetUnavailable, roleFallbackSource, pdfReadingSettings, Session } = await import('../ui/session.ts')
const { createDesktopProjectApi } = await import('../ui/desktopProjectApi.ts')
const {
  default: Connections,
  CodexAuthSection,
  CodexRuntimeCard,
  CodexRuntimeSection,
  NewConnection,
  RoleAssignmentsSection,
  SavedConnectionsSection,
  applyHttpDiscoveryResult,
  canSubmitConnection,
  cancelCodexLoginFlow,
  cancelCodexRuntimeFlow,
  codexCatalogMessage,
  codexInstallActionLabel,
  codexOperationLabel,
  codexRuntimeStatusMeta,
  deriveInitialCodexAuth,
  fetchCodexAuthStatus,
  fetchCodexModels,
  fetchHttpModels,
  installCodexRuntimeFlow,
  isCodexRuntimeBusy,
  logoutCodexFlow,
  pollCodexAuthStatus,
  removeCodexRuntimeFlow,
  resetEndpointCredentialsAndModels,
  resolveCodexSelection,
  resolveEndpointApiKey,
  resolveHttpDropdownModel,
  saveAndAssignConnection,
  savedCodexRuntimeBadge,
  startCodexLoginFlow,
  verifyCodexRuntimeFlow,
} = await import('../ui/Connections.tsx')
const {
  default: SetupWizard,
  applyLateHardwareAdvice,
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
  PdfReadingControls,
  componentStatus,
  downloadButtonLabel,
  ocrEngineOptions,
  shouldSuggestSuryaFallback,
} = await import('../ui/Models.tsx')
const { shouldAutoOpenWizard, syncOcrPreference } = await import('../ui/App.tsx')
const { explainFallback } = await import('../src/hardware.ts')
const { default: Project } = await import('../ui/Project.tsx')
const { computeRunAvailability } = await import('../ui/Inspector.tsx')

function makeInventory(overrides: Partial<Record<'layout' | 'surya' | 'ocr' | 'table' | 'cuda', Partial<ComponentInventory>>> = {}): ComponentInventory[] {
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
    codexRuntime: null,
    modelInventory,
    preferences: {
      setupWizard: { completed: false, skipped: false },
      ocrModel: 'surya',
      ocrModelChosen: false,
      wizardNeeded: true,
    },
    roles: { chat: undefined, schema: undefined, extract: undefined },
    sources: [],
    schemas: [],
    ...overrides,
  }
}

function renderWithSession(
  node: React.ReactElement,
  data: WorkspaceState = makeWorkspace(),
  busy = '',
  extra: { hardware?: HardwareReport | null; hardwareLoading?: boolean; refreshHardware?: () => Promise<void> } = {},
) {
  return renderToStaticMarkup(
    React.createElement(Session.Provider, {
      value: {
        data,
        busy,
        error: '',
        notice: '',
        work: async () => true,
        connect: () => {},
        ...extra,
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
    [{ phase: 'done', result: { status: 'not_installed', models: [] } }, /role="alert"[^>]*>Codex CLI is not installed/],
    [{ phase: 'done', result: { status: 'unauthenticated', models: [] } }, /role="alert"[^>]*>Not signed in to Codex/],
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
    assert.doesNotMatch(html, /codex login/i)
    assert.match(html, /<button[^>]*type="submit"[^>]*disabled=""/)
    assert.doesNotMatch(html, /<input[^>]*name="model"/)
  }

  for (const provider of ['openai', 'openai-compatible'] as const) {
    const htmlManual = renderWithSession(
      React.createElement(NewConnection, { initialProvider: provider }),
    )
    assert.match(htmlManual, /<input[^>]*name="model"/)
    assert.doesNotMatch(htmlManual, /<select[^>]*name="model"/)
    assert.match(htmlManual, /Fetch models/)
    assert.doesNotMatch(htmlManual, /Refresh models/)
    assert.doesNotMatch(htmlManual, /<button[^>]*type="submit"[^>]*disabled=""/)

    // Discovered /models dropdown renders <select name="model"> and Enter manually toggle.
    const htmlDiscovered = renderWithSession(
      React.createElement(NewConnection, {
        initialProvider: provider,
        initialHttpModels: { phase: 'done', models: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] },
        initialModel: 'gpt-4o',
      }),
    )
    assert.match(htmlDiscovered, /<select[^>]*name="model"/)
    assert.match(htmlDiscovered, /<option[^>]*value="gpt-4o"/)
    assert.match(htmlDiscovered, /<option[^>]*value="gpt-4o-mini"/)
    assert.match(htmlDiscovered, /Enter manually/)

    // Failed /models discovery falls back cleanly to manual input with error hint.
    const htmlError = renderWithSession(
      React.createElement(NewConnection, {
        initialProvider: provider,
        initialHttpModels: { phase: 'error', message: explain('provider_unavailable') },
      }),
    )
    assert.match(htmlError, /<input[^>]*name="model"/)
    assert.match(htmlError, /Enter the model ID manually\./)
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
    { method: 'assign', params: { extract: 'conn-123', chat: 'conn-123', schema: 'conn-123', onlyIfUnset: ['chat', 'schema'] } },
  ])

  // Template already follows Assistant. Adding an extraction connection must not split them.
  const partialCalls: Array<{ method: string; params: unknown }> = []
  await saveAndAssignConnection(
    async <T>(method: string, params: object = {}) => {
      partialCalls.push({ method, params })
      if (method === 'addConnection') {
        return {
          id: 'conn-456',
          provider: 'openai',
          model: 'gpt-4o',
          baseUrl: 'https://api.openai.com/v1',
          credential: 'session',
          contextTokens: 128000,
          maxTokens: 8192,
        } as T
      }
      return null as T
    },
    { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-test' },
    { chat: target, schema: undefined, extract: undefined },
  )
  assert.deepEqual(partialCalls[1], {
    method: 'assign',
    params: { extract: 'conn-456' },
  })

  // fetchHttpModels discovers models from listModels IPC and falls back cleanly on error.
  const httpOk = await fetchHttpModels(
    async <T>(method: string, params: object = {}) => {
      assert.equal(method, 'listModels')
      assert.deepEqual(params, { providerId: 'openai', apiKey: 'sk-test' })
      return [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] as T
    },
    { providerId: 'openai', apiKey: 'sk-test' },
    '',
  )
  assert.deepEqual(httpOk, {
    state: { phase: 'done', models: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] },
    model: 'gpt-4o',
  })

  const httpFailed = await fetchHttpModels(
    async () => { throw Error('provider_unavailable') },
    { providerId: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1' },
    'manual-model',
  )
  assert.equal(httpFailed.state.phase, 'error')
  assert.equal(httpFailed.model, 'manual-model')

  const failed = await fetchCodexModels(async () => { throw Error('ipc_down') }, 'm1')
  assert.deepEqual(failed, { state: { phase: 'error' }, model: '' })
  assert.equal(canSubmitConnection('codex-cli', failed.state, ''), false)
})

test('Connections: guided Codex auth states, copy/browser fallback, controllers, and API key coexistence', async () => {
  // Unauthenticated state renders Sign in with Codex and never shows manual CLI instructions.
  const unauthHtml = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: { status: 'unauthenticated', models: [] } },
      initialAuth: { state: 'unauthenticated' },
    }),
  )
  assert.match(unauthHtml, /Not signed in to Codex \(ChatGPT\/OpenAI\)/)
  assert.match(unauthHtml, /<button[^>]*type="button"[^>]*>Sign in with Codex<\/button>/)
  assert.doesNotMatch(unauthHtml, /run codex login/i)

  // Pending state renders live status, Open browser, Copy link, selectable readonly URL, and Cancel.
  const fakeAuthUrl = 'https://auth.openai.com/oauth/authorize?client_id=test-client&state=fake-state'
  const pendingHtml = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: { status: 'unauthenticated', models: [] } },
      initialAuth: { state: 'pending', loginId: 'login-1', authUrl: fakeAuthUrl },
    }),
  )
  assert.match(pendingHtml, /role="status"[^>]*>Waiting for browser sign-in/)
  assert.match(pendingHtml, /type="url"[^>]*readonly=""[^>]*value="https:\/\/auth\.openai\.com\/oauth\/authorize\?client_id=test-client&amp;state=fake-state"/i)
  assert.match(pendingHtml, /<button[^>]*type="button"[^>]*>Copy link<\/button>/)
  assert.match(pendingHtml, /<button[^>]*type="button"[^>]*>Open browser<\/button>/)
  assert.match(pendingHtml, /<button[^>]*type="button"[^>]*>Cancel<\/button>/)

  const pendingLaunchFailedHtml = renderWithSession(
    React.createElement(CodexAuthSection, {
      auth: { state: 'pending', loginId: 'login-1', authUrl: fakeAuthUrl },
      browserLaunchFailed: true,
      copiedState: 'copied',
      onStartLogin: () => {},
      onOpenBrowser: () => {},
      onCopyUrl: () => {},
      onCancelLogin: () => {},
      onLogout: () => {},
    }),
  )
  assert.match(pendingLaunchFailedHtml, /role="alert"[^>]*>Could not open your browser automatically/)
  assert.match(pendingLaunchFailedHtml, /role="status"[^>]*>Copied</)

  // Authenticated state renders signed-in status, Sign out, Use another account, and active model dropdown.
  const readyCatalog: CodexCatalogResult = {
    status: 'ready',
    models: [
      { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', isDefault: true },
      { id: 'gpt-5-mini', label: 'gpt-5-mini', isDefault: false },
    ],
  }
  const authHtml = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: readyCatalog },
      initialModel: 'gpt-5.2-codex',
    }),
  )
  assert.match(authHtml, /Signed in to Codex \(ChatGPT\/OpenAI\)/)
  assert.match(authHtml, /<button[^>]*type="button"[^>]*>Sign out<\/button>/)
  assert.match(authHtml, /<button[^>]*type="button"[^>]*>Use another account<\/button>/)
  assert.match(authHtml, /<select[^>]*name="model"/)
  assert.doesNotMatch(authHtml, /<button[^>]*type="submit"[^>]*disabled=""/)

  // Error state renders safe error explanation and retry button.
  assert.equal(explain('codex_login_failed'), 'Could not complete Codex sign-in. Try signing in again.')
  const errorHtml = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: { status: 'unauthenticated', models: [] } },
      initialAuth: { state: 'error', errorCode: 'codex_login_failed' },
    }),
  )
  assert.match(errorHtml, /Could not complete Codex sign-in\. Try signing in again\./)
  assert.match(errorHtml, /<button[^>]*type="button"[^>]*>Try again<\/button>/)

  // deriveInitialCodexAuth falls back cleanly when initialAuth is omitted.
  assert.deepEqual(deriveInitialCodexAuth({ phase: 'done', result: readyCatalog }), { state: 'authenticated' })
  assert.deepEqual(deriveInitialCodexAuth({ phase: 'done', result: { status: 'unauthenticated', models: [] } }), { state: 'unauthenticated' })
  assert.deepEqual(deriveInitialCodexAuth({ phase: 'done', result: { status: 'not_installed', models: [] } }), { state: 'not_installed' })
  assert.deepEqual(deriveInitialCodexAuth({ phase: 'error' }), { state: 'error', errorCode: 'provider_unavailable' })

  // Controller helpers: startCodexLoginFlow, browser launch fallback, pollCodexAuthStatus -> auto codexModels, cancel, logout.
  const flowCalls: Array<{ method: string; params: unknown }> = []
  let pollStep = 0
  let signedIn = false
  const flowInvoke = async <T>(method: string, params: object = {}) => {
    flowCalls.push({ method, params })
    if (method === 'codexLoginStart') {
      return { loginId: 'login-42', authUrl: fakeAuthUrl } as T
    }
    if (method === 'openCodexLoginUrl') return null as T
    if (method === 'codexAuthStatus') {
      pollStep += 1
      if (pollStep === 1) return { state: 'pending', loginId: 'login-42', authUrl: fakeAuthUrl } as T
      signedIn = true
      return { state: 'authenticated' } as T
    }
    if (method === 'codexModels') {
      return (signedIn ? readyCatalog : { status: 'unauthenticated', models: [] }) as T
    }
    if (method === 'codexLoginCancel') return { cancelled: true } as T
    if (method === 'codexLogout') {
      signedIn = false
      return { state: 'unauthenticated' } as T
    }
    return null as T
  }

  const started = await startCodexLoginFlow(flowInvoke)
  assert.deepEqual(started, {
    status: { state: 'pending', loginId: 'login-42', authUrl: fakeAuthUrl },
    browserOpened: true,
  })
  assert.deepEqual(flowCalls.slice(0, 2), [
    { method: 'codexLoginStart', params: {} },
    { method: 'openCodexLoginUrl', params: { url: fakeAuthUrl } },
  ])

  const pollPending = await pollCodexAuthStatus(flowInvoke, '')
  assert.deepEqual(pollPending, { auth: { state: 'pending', loginId: 'login-42', authUrl: fakeAuthUrl } })

  const pollReady = await pollCodexAuthStatus(flowInvoke, '')
  assert.deepEqual(pollReady, {
    auth: { state: 'authenticated' },
    catalog: { phase: 'done', result: readyCatalog },
    model: 'gpt-5.2-codex',
  })

  const loggedOut = await logoutCodexFlow(flowInvoke, 'gpt-5.2-codex')
  assert.deepEqual(loggedOut, {
    auth: { state: 'unauthenticated' },
    catalog: { phase: 'done', result: { status: 'unauthenticated', models: [] } },
    model: '',
  })

  const cancelled = await cancelCodexLoginFlow(flowInvoke)
  assert.deepEqual(cancelled, { state: 'unauthenticated' })

  // Browser launch failure keeps pending state and surfaces fallback flag.
  const startedNoBrowser = await startCodexLoginFlow(async <T>(method: string) => {
    if (method === 'codexLoginStart') return { loginId: 'login-99', authUrl: fakeAuthUrl } as T
    if (method === 'openCodexLoginUrl') throw Error('browser_launch_failed')
    return null as T
  })
  assert.deepEqual(startedNoBrowser, {
    status: { state: 'pending', loginId: 'login-99', authUrl: fakeAuthUrl },
    browserOpened: false,
  })

  // Stale-generation guard cancels login immediately without opening browser when invalidated mid-flight.
  const staleCalls: string[] = []
  let stale = false
  const staleResult = await startCodexLoginFlow(async <T>(method: string) => {
    staleCalls.push(method)
    if (method === 'codexLoginStart') {
      stale = true
      return { loginId: 'login-stale', authUrl: fakeAuthUrl } as T
    }
    if (method === 'codexLoginCancel') return { cancelled: true } as T
    return null as T
  }, () => stale)
  assert.deepEqual(staleResult, {
    status: { state: 'unauthenticated' },
    browserOpened: false,
  })
  assert.deepEqual(staleCalls, ['codexLoginStart', 'codexLoginCancel'])

  // Start failure maps safely without exposing raw upstream error strings.
  const startFailed = await startCodexLoginFlow(async () => { throw Error('raw secret internal trace') })
  assert.deepEqual(startFailed, {
    status: { state: 'error', errorCode: 'codex_login_failed' },
    browserOpened: false,
  })
  const authStatusFailed = await fetchCodexAuthStatus(async () => { throw Error('keyring_unavailable') })
  assert.deepEqual(authStatusFailed, { state: 'error', errorCode: 'keyring_unavailable' })

  // codex_platform_blocked is preserved unmasked by fetchCodexAuthStatus and startCodexLoginFlow.
  const authBlocked = await fetchCodexAuthStatus(async () => { throw Error('codex_platform_blocked') })
  assert.deepEqual(authBlocked, { state: 'error', errorCode: 'codex_platform_blocked' })
  const loginBlocked = await startCodexLoginFlow(async () => { throw Error('codex_platform_blocked') })
  assert.deepEqual(loginBlocked, {
    status: { state: 'error', errorCode: 'codex_platform_blocked' },
    browserOpened: false,
  })

  // Coexistence of codex-cli, openai, and openai-compatible in Connections.
  const mixedState = makeWorkspace({
    connections: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        provider: 'codex-cli',
        model: 'gpt-5.2-codex',
        baseUrl: 'codex://local',
        credential: 'none',
        contextTokens: 128000,
        maxTokens: 8192,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        provider: 'openai',
        model: 'gpt-5',
        baseUrl: 'https://api.openai.com/v1',
        credential: 'remembered',
        contextTokens: 128000,
        maxTokens: 8192,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        provider: 'openai-compatible',
        model: 'local-llm',
        baseUrl: 'http://127.0.0.1:8080/v1',
        credential: 'session',
        contextTokens: 32768,
        maxTokens: 8192,
      },
    ],
    sessionMissing: ['33333333-3333-4333-8333-333333333333'],
    roles: {
      chat: undefined,
      schema: undefined,
      extract: {
        id: '11111111-1111-4111-8111-111111111111',
        provider: 'codex-cli',
        model: 'gpt-5.2-codex',
        baseUrl: 'codex://local',
        credential: 'none',
        contextTokens: 128000,
        maxTokens: 8192,
      },
    },
  })
  const mixedHtml = renderWithSession(React.createElement(Connections), mixedState)
  assert.match(mixedHtml, /1 · Codex CLI · gpt-5\.2-codex/)
  assert.match(mixedHtml, /2 · OpenAI · gpt-5/)
  assert.match(mixedHtml, /3 · OpenAI compatible · local-llm/)
  assert.match(mixedHtml, /codex:\/\/local · ChatGPT account/)
  assert.match(mixedHtml, /https:\/\/api\.openai\.com\/v1\/chat\/completions/)
  assert.match(mixedHtml, /http:\/\/127\.0\.0\.1:8080\/v1\/chat\/completions/)
  assert.match(mixedHtml, /System keychain/)
  assert.match(mixedHtml, /Session key missing/)
  assert.match(mixedHtml, /Restore session/)
  assert.doesNotMatch(mixedHtml, /Follows Extraction/)
  assert.equal(effectiveRoleSource(mixedState, 'chat').kind, 'none')
  assert.equal(effectiveRoleSource(mixedState, 'schema').kind, 'none')
  assert.equal(effectiveRoleTarget(mixedState, 'schema'), undefined)

  const chatAssignedState = makeWorkspace({
    connections: mixedState.connections,
    roles: {
      chat: mixedState.connections[1],
      schema: undefined,
      extract: mixedState.connections[0],
    },
  })
  const chatFallbackHtml = renderWithSession(React.createElement(RoleAssignmentsSection), chatAssignedState)
  assert.match(chatFallbackHtml, /Follows Chat/)
  assert.equal(effectiveRoleSource(chatAssignedState, 'schema').kind, 'chat')
  assert.equal(effectiveRoleTarget(chatAssignedState, 'schema')?.id, '22222222-2222-4222-8222-222222222222')
})

test('RapidOCR starts unchecked and requires a separate download from the import OCR engines', () => {
  const inventory = makeInventory()
  const item = inventory.find(entry => entry.kind === 'rapidocr')!
  assert.equal(item.repo, 'pypi/rapidocr')
  const defaults = initialWizardSelection(inventory)
  assert.equal(defaults.rapidocr, false)
  assert.ok(wizardDownloadItems(defaults, inventory).every(entry => entry.kind !== item.kind))
  const selected = { ...defaults, layout: false, surya: false, rapidocr: true }
  const plan = [{ kind: item.kind, revision: item.revision }]
  assert.deepEqual(wizardDownloadItems(selected, inventory), plan)
  assert.equal(wizardMissingTotalBytes(selected, inventory), item.size)
  assert.deepEqual(ocrEngineOptions(inventory).map(opt => opt.id), ['surya', 'granite_docling_v2_2b'])
  assert.equal(showWizardOcrSelector(selected, inventory), false)
  // Word highlights must leave the import choice unchanged, including when the picker is hidden.
  for (const chosen of ['surya', 'granite_docling_v2_2b'] as const) {
    assert.equal(resolveWizardOcrModel(selected, inventory, chosen),
      resolveWizardOcrModel({ ...selected, rapidocr: false }, inventory, chosen))
  }
  const failed = { kind: item.kind, state: 'failed' as const, bytes: 0, total: item.size }
  assert.deepEqual(remainingQueueItems(failed, inventory, []), plan)
  assert.deepEqual(remainingQueueItems(failed, [], []), [])
  assert.deepEqual(wizardDownloadItems(selected, [{ ...item, installed: true }]), [])

  const data = makeWorkspace({ modelInventory: inventory })
  const wizard = renderWithSession(React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }), data)
  assert.match(wizard, /Word highlights on scans — RapidOCR/)
  assert.match(wizard, /The PDF reader works without this download/)
  assert.ok(wizard.includes(`PyPI · RapidOCR ${rapidocrVersion}`))
  assert.doesNotMatch(wizard, /<input[^>]*-rapidocr"[^>]*checked/)
  const panel = renderWithSession(React.createElement(Models), data)
  assert.match(panel, /Download Word highlights on scans · RapidOCR/)
  assert.doesNotMatch(panel, /Confirm download/)
  const confirm = renderWithSession(React.createElement(Models, { initialConfirm: plan[0] }), data)
  assert.ok(confirm.includes(`PyPI · RapidOCR ${rapidocrVersion}`))
  assert.ok(confirm.includes(item.revision))
  assert.ok(confirm.includes(item.size.toLocaleString('en-US') + ' bytes'))
  assert.match(confirm, /Confirm download/)
})

test('PDF reading uses installed models, keeps manual choices and names missing components', () => {
  const installed = { installed: true }
  const ws = makeWorkspace({ modelInventory: makeInventory({ layout: installed, surya: installed, table: installed }) })
  const render = (reading: ReturnType<typeof pdfReadingSettings>) =>
    renderToStaticMarkup(React.createElement(PdfReadingControls, {
      inventory: ws.modelInventory, reading, onModelChange: () => {}, onOcrChange: () => {},
    }))
  const enabled = pdfReadingSettings(ws)
  assert.deepEqual(enabled, { ocr: true, ocrModel: 'surya', missing: [] })
  assert.match(render(enabled), /type="checkbox"[^>]*checked/)
  assert.doesNotMatch(render(enabled), /role="status"/)
  assert.equal(pdfReadingSettings(ws, 'surya', false).ocr, false)

  ws.modelInventory = makeInventory({ layout: installed, ocr: installed })
  ws.preferences.ocrModelChosen = true
  const unavailable = pdfReadingSettings(ws)
  assert.equal(unavailable.ocr, false)
  assert.equal(unavailable.ocrModel, 'surya')
  assert.match(render(unavailable), /role="status"[^>]*>[^<]*Surya 2, TableFormer/)
  assert.doesNotMatch(render(unavailable), /type="checkbox"[^>]*checked/)
  assert.match(render(unavailable), /Granite Docling v2 2B/)
  assert.equal(pdfReadingSettings(ws, 'granite_docling_v2_2b').ocr, true)
  ws.preferences.ocrModel = 'granite_docling_v2_2b'
  assert.equal(pdfReadingSettings(ws).ocr, true)
  ws.modelInventory = makeInventory({ ocr: { partialBytes: 123 } })
  assert.deepEqual(pdfReadingSettings(ws).missing, ['Layout (required)', 'Granite Docling v2 2B', 'TableFormer'])
  assert.equal(pdfReadingSettings(ws).ocr, false)
  ws.modelInventory = makeInventory({ layout: installed, ocr: installed, table: installed })
  assert.equal(pdfReadingSettings(ws).ocr, true)
  assert.equal(pdfReadingSettings(ws, ws.preferences.ocrModel, false).ocr, false)
})

test('project rereads use the available saved engine unless the researcher opted out', async () => {
  const ws = makeWorkspace({ modelInventory: makeInventory({ ocr: { installed: true } }) })
  ws.preferences.ocrModel = 'granite_docling_v2_2b'
  const requests: Record<string, unknown>[] = []
  let optOut = false
  const api = createDesktopProjectApi(async (method, params) => {
    assert.equal(method, 'reprocess')
    requests.push(params)
    return { documentId: 'd', id: 'next', revisionNumber: 2 } as never
  }, {
    getWorkspace: () => ws,
    getReprocessDefaults: () => optOut ? { ocr: false, ocrModel: 'granite_docling_v2_2b' } : undefined,
  })
  const input = { expectedRepresentationId: 'current', requestKey: 'key', layout: 'pages' as const }
  await api.reprocessSourceDocument('p', 'd', input)
  optOut = true
  await api.reprocessSourceDocument('p', 'd', { ...input, requestKey: 'new-key' })
  assert.deepEqual(requests.map(({ ocr, ocrModel }) => [ocr, ocrModel]), [
    [true, 'granite_docling_v2_2b'], [false, 'granite_docling_v2_2b'],
  ])
})

test('TableFormer and local review models require an explicit choice separate from layout and OCR', () => {
  const inventory = fallbackInventory(null)
  const defaults = initialWizardSelection(inventory)
  assert.deepEqual(wizardDownloadItems(defaults, inventory).map(item => item.kind), ['layout', 'surya'])
  for (const kind of ['table', 'embedding', 'support'] as const) {
    const selected = { ...defaults, layout: false, surya: false, [kind]: true }
    assert.deepEqual(wizardDownloadItems(selected, inventory), [{ kind, revision: models[kind].revision }])
    const html = renderWithSession(
      React.createElement(Models, { initialConfirm: { kind, revision: models[kind].revision } }),
      makeWorkspace({ modelInventory: inventory }),
    )
    assert.ok(html.includes(models[kind].repo))
    assert.ok(html.includes(models[kind].revision))
    assert.match(html, /Confirm download/)
  }
})

test('SetupWizard: defaults, download queue planning, retry filtering, and Step 1 / Step 2 rendering', () => {
  const fresh = makeInventory({ cuda: { installed: false } })
  const freshSel = initialWizardSelection(fresh, 'surya')
  assert.deepEqual(freshSel, { layout: true, surya: true, ocr: false, table: false, embedding: false, support: false, rapidocr: false, cuda: false })
  assert.equal(showWizardOcrSelector(freshSel, fresh), false)
  // Without a visible choice the wizard must not pin the provisional
  // default or overwrite the user's saved choice when installing other models.
  assert.equal(resolveWizardOcrModel(freshSel, fresh, 'granite_docling_v2_2b'), undefined)
  assert.equal(resolveWizardOcrModel({ ...freshSel, surya: false }, fresh, 'surya'), undefined)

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
  assert.deepEqual(granSel, { layout: false, surya: false, ocr: true, table: false, embedding: false, support: false, rapidocr: false, cuda: false })
  assert.deepEqual(wizardDownloadItems(granSel, graniteInstalled), [])
  assert.equal(resolveWizardOcrModel(granSel, graniteInstalled, 'surya'), undefined)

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

test('SetupWizard R3: multi-step Easy setup covers Step 1 (Codex, OpenAI, OpenAI-compatible, saved connections), Step 2 Back/Surya 2, and downloading auto-step', () => {
  // Shared sections render nothing when there are no saved connections.
  assert.equal(renderWithSession(React.createElement(RoleAssignmentsSection)), '')
  assert.equal(renderWithSession(React.createElement(SavedConnectionsSection)), '')

  // Default Step 1 ('account') when not downloading.
  const defaultStep1 = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: { status: 'unauthenticated', models: [] } },
      initialAuth: { state: 'unauthenticated' },
    }),
  )
  assert.match(defaultStep1, /aria-label="Easy setup"/)
  assert.match(defaultStep1, /<h2[^>]*>Easy setup<\/h2>/)
  assert.match(defaultStep1, /Step 1 of 2 · Account &amp; AI model/)
  assert.match(defaultStep1, /aria-current="step"[^>]*><span[^>]*>1\. Account &amp; AI model/)
  assert.match(defaultStep1, /<select[^>]*name="provider"/)
  assert.match(defaultStep1, /<option[^>]*value="codex-cli"[^>]*>Codex CLI<\/option>/)
  assert.match(defaultStep1, /<option[^>]*value="openai"[^>]*>OpenAI<\/option>/)
  assert.match(defaultStep1, /<option[^>]*value="openai-compatible"[^>]*>OpenAI compatible<\/option>/)
  assert.match(defaultStep1, /<button[^>]*type="button"[^>]*>Sign in with Codex<\/button>/)
  assert.match(defaultStep1, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save connection<\/button>/)
  assert.match(defaultStep1, /Save a connection above, or choose Skip for now to configure models later\./)
  assert.match(defaultStep1, /<button[^>]*type="button"[^>]*>Skip for now<\/button>/)
  assert.match(defaultStep1, /<button[^>]*type="button"[^>]*disabled=""[^>]*>Continue<\/button>/)
  assert.doesNotMatch(defaultStep1, /Layout Detection — Heron-101/)

  // Step 1 with OpenAI API key provider.
  const step1OpenAI = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialProvider: 'openai',
    }),
  )
  assert.match(step1OpenAI, /https:\/\/api\.openai\.com\/v1\/chat\/completions/)
  assert.match(step1OpenAI, /<input[^>]*name="model"/)
  assert.match(step1OpenAI, /<input[^>]*required=""[^>]*name="key"/)
  assert.match(step1OpenAI, /Remember in system keychain/)
  assert.doesNotMatch(step1OpenAI, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save connection<\/button>/)

  // Step 1 with OpenAI-compatible provider.
  const step1Compat = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialProvider: 'openai-compatible',
    }),
  )
  assert.match(step1Compat, /Base URL/)
  assert.match(step1Compat, /<input[^>]*type="url"[^>]*name="url"/)
  assert.match(step1Compat, /API key \(optional\)/)
  assert.match(step1Compat, /Remember in system keychain/)

  // Step 1 with Codex authenticated + ready catalog inside wizard.
  const readyCatalog: CodexCatalogResult = {
    status: 'ready',
    models: [{ id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', isDefault: true }],
  }
  const step1CodexReady = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: readyCatalog },
      initialModel: 'gpt-5.2-codex',
    }),
  )
  assert.match(step1CodexReady, /Signed in to Codex \(ChatGPT\/OpenAI\)/)
  assert.match(step1CodexReady, /GPT-5\.2 Codex \(gpt-5\.2-codex\)/)
  assert.doesNotMatch(step1CodexReady, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save connection<\/button>/)

  // Reopening wizard when connections already exist shows shared role & saved connections sections and enables Continue.
  const existingWorkspace = makeWorkspace({
    preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', ocrModelChosen: true, wizardNeeded: false },
    connections: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        provider: 'codex-cli',
        model: 'gpt-5.2-codex',
        baseUrl: 'codex://local',
        credential: 'none',
        contextTokens: 128000,
        maxTokens: 8192,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        provider: 'openai',
        model: 'gpt-5',
        baseUrl: 'https://api.openai.com/v1',
        credential: 'remembered',
        contextTokens: 128000,
        maxTokens: 8192,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        provider: 'openai-compatible',
        model: 'local-llm',
        baseUrl: 'http://127.0.0.1:8080/v1',
        credential: 'session',
        contextTokens: 32768,
        maxTokens: 8192,
      },
    ],
    sessionMissing: ['33333333-3333-4333-8333-333333333333'],
    roles: {
      chat: undefined,
      schema: undefined,
      extract: {
        id: '11111111-1111-4111-8111-111111111111',
        provider: 'codex-cli',
        model: 'gpt-5.2-codex',
        baseUrl: 'codex://local',
        credential: 'none',
        contextTokens: 128000,
        maxTokens: 8192,
      },
    },
  })
  const reopenedStep1 = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {} }),
    existingWorkspace,
  )
  assert.match(reopenedStep1, /Add another connection/)
  assert.match(reopenedStep1, /Models for new work/)
  assert.match(reopenedStep1, /Saved connections/)
  assert.match(reopenedStep1, /1 · Codex CLI · gpt-5\.2-codex/)
  assert.match(reopenedStep1, /2 · OpenAI · gpt-5/)
  assert.match(reopenedStep1, /3 · OpenAI compatible · local-llm/)
  assert.match(reopenedStep1, /Use for all/)
  assert.match(reopenedStep1, /Test connection/)
  assert.match(reopenedStep1, /Forget/)
  assert.match(reopenedStep1, /Restore session/)
  assert.doesNotMatch(reopenedStep1, /Save a connection above, or choose Skip for now to configure models later\./)
  assert.doesNotMatch(reopenedStep1, /<button[^>]*type="button"[^>]*disabled=""[^>]*>Continue<\/button>/)
  assert.match(reopenedStep1, /<button[^>]*type="button"[^>]*>Continue<\/button>/)

  // Step 2 ('select') shows step heading, Back button, PDF models, Surya 2, CUDA, Skip for now, Download selected.
  const step2Select = renderWithSession(
    React.createElement(SetupWizard, {
      onClose: () => {},
      initialStep: 'select',
    }),
    makeWorkspace({
      modelInventory: makeInventory({ cuda: { installed: false } }),
      cuda: { repo: 'free/cuda-runtime', revision: 'a'.repeat(40), size: 100_000_000, expanded: 250_000_000, installed: false },
    }),
  )
  assert.match(step2Select, /Step 2 of 2 · PDF parsing models/)
  assert.match(step2Select, /aria-current="step"[^>]*><span[^>]*>2\. PDF parsing models/)
  assert.match(step2Select, /<button[^>]*type="button"[^>]*>Back<\/button>/)
  assert.match(step2Select, /Layout Detection — Heron-101/)
  assert.match(step2Select, /OCR — Surya 2/)
  assert.match(step2Select, /OCR — Granite Docling v2 2B/)
  assert.match(step2Select, /NVIDIA GPU Acceleration \(CUDA\)/)
  assert.match(step2Select, /<button[^>]*type="button"[^>]*>Skip for now<\/button>/)
  assert.match(step2Select, /<button[^>]*type="button"[^>]*>Download selected<\/button>/)

  const step2Busy = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }),
    makeWorkspace(),
    'Saving preferences…',
  )
  assert.match(step2Busy, /<button[^>]*disabled=""[^>]*>Back</)

  // Default step automatically opens to 'progress' when a download is active.
  const autoProgress = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {} }),
    makeWorkspace({
      preparation: {
        kind: 'surya',
        state: 'downloading',
        bytes: 50,
        total: 100,
        overallBytes: 50,
        overallTotal: 100,
        queue: [{ kind: 'surya', state: 'downloading', bytes: 50, total: 100 }],
      },
    }),
  )
  assert.match(autoProgress, /Step 2 of 2 · PDF parsing models/)
  assert.match(autoProgress, /Overall progress/)
  assert.match(autoProgress, />Cancel</)
})

test('Models: renders all cards, statuses, active OCR selector, confirmation, verify, remove, and wizard launch', () => {
  const inv = makeInventory({
    layout: { installed: true, partialBytes: 306_817_853 },
    surya: { installed: false, partialBytes: 2_500_000 },
    ocr: { installed: false, partialBytes: 0 },
    cuda: { installed: false, partialBytes: 0 },
  })
  const get = (kind: ComponentInventory['kind']) => inv.find(item => item.kind === kind)!
  assert.equal(componentStatus(get('layout'), null).label, 'Installed')
  assert.match(componentStatus(get('surya'), null).label, /^Partial \(2\.5 MB\)$/)
  assert.equal(componentStatus(get('ocr'), null).label, 'Not installed')
  assert.equal(downloadButtonLabel(get('surya')), 'Resume OCR · Surya 2')
  assert.equal(downloadButtonLabel(get('ocr')), 'Download OCR · Granite Docling v2 2B')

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
  assert.doesNotMatch(html, /Verify and enable word highlights|Turn off word highlights/)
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
      makeWorkspace({ preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', ocrModelChosen: true, wizardNeeded: false } }),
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

  // Project sources surface incomplete pages for local OCR reprocessing (aligned with Web).
  const projectIncompleteWs = makeWorkspace({
    projects: [{
      id: 'proj-1',
      name: 'Scans',
      sourceDocumentCount: 1,
      summary: {
        phase: 'schema',
        extractionCount: 0,
        extractedSourceDocumentCount: 0,
        reviewedSourceDocumentCount: 0,
        staleSourceDocumentCount: 0,
        pendingExtractionSourceDocumentCount: 1,
        currentSchemaRevisionId: null,
        schemaStabilised: false,
        currentSchemaRevisionReviewed: false,
        runningBatch: null,
      },
    }],
    projectId: 'proj-1',
    sources: [{
      id: 'src-1',
      documentId: 'doc-1',
      projectId: 'proj-1',
      name: 'scan.pdf',
      generation: 'g1',
      sha256: 'a'.repeat(64),
      digest: 'b'.repeat(64),
      info: { incompletePages: [2], ocr: null },
    }],
    preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'surya', ocrModelChosen: true, wizardNeeded: false },
  })
  const projectIncompleteHtml = renderWithSession(
    React.createElement(Project, {
      data: projectIncompleteWs,
      projectId: 'proj-1',
      activeDocumentId: 'doc-1',
      openDocument: () => {},
      onOpenTemplate: () => {},
      onHome: () => {},
      onImport: () => {},
      onReprocess: () => {},
      modelControls: null,
      runs: null,
    }),
    projectIncompleteWs,
  )
  assert.match(projectIncompleteHtml, /Incomplete pages: 2/)
  assert.match(projectIncompleteHtml, /scan\.pdf/)

  assert.equal(explain(Error('ocr_missing')), 'Download the selected OCR model in PDF models or turn off local OCR.')
  // All P1 error codes have dedicated human-readable explain() messages.
  for (const code of [
    'schema_not_ready_to_stabilise',
    'revision_conflict',
    'extraction_schema_has_extractions',
    'merge_input_too_large',
    'model_output_truncated',
    'invalid_model_output',
    'schema_import_failed',
    'unknown_operation',
  ] as const) {
    assert.notEqual(explain(code), 'Check the inputs and try again.', `Missing explain() for ${code}`)
  }
})

test('Hardware UI integration: wizard CUDA pre-selection, touched guard, disclosures, AMD/Apple Silicon notices, Models suggestion, and Template fallbacks', () => {
  const nvidiaReport: HardwareReport = {
    schema: 1,
    generation: 1,
    status: 'ok',
    platform: 'windows',
    arch: 'x86_64',
    memoryBytes: 32 * GIB,
    unified: false,
    virtualized: false,
    adapters: [
      {
        vendor: 'nvidia',
        kind: 'discrete',
        name: 'NVIDIA GeForce RTX 4070',
        dedicatedBytes: 12 * GIB,
        sharedBytes: 16 * GIB,
        budgetRemainingBytes: 11 * GIB,
        driver: { name: 'dxgi', version: '32.0.15.7012' },
        cuda: { driverApiVersion: 13000, computeMajor: 8, computeMinor: 9, driverState: 'available' },
        rocm: null,
      },
    ],
    issues: [],
  }
  const amdReport: HardwareReport = {
    ...nvidiaReport,
    adapters: [
      {
        vendor: 'amd',
        kind: 'discrete',
        name: 'AMD Radeon RX 7800 XT',
        dedicatedBytes: 16 * GIB,
        sharedBytes: 16 * GIB,
        budgetRemainingBytes: 15 * GIB,
        driver: { name: 'dxgi', version: null },
        cuda: null,
        rocm: null,
      },
    ],
  }
  const macReport: HardwareReport = {
    schema: 1,
    generation: 1,
    status: 'ok',
    platform: 'macos',
    arch: 'aarch64',
    memoryBytes: 24 * GIB,
    unified: true,
    virtualized: false,
    adapters: [
      {
        vendor: 'apple',
        kind: 'unified',
        name: 'Apple M3 Pro',
        dedicatedBytes: null,
        sharedBytes: null,
        budgetRemainingBytes: null,
        driver: { name: 'metal', version: null },
        cuda: null,
        rocm: null,
      },
    ],
    issues: [],
  }

  const invWithCuda = makeInventory({ cuda: { installed: false } })
  const invWithoutCuda = makeInventory()
  const nvAdvice = recommend(nvidiaReport, { cudaOffered: true })
  const amdAdvice = recommend(amdReport, { cudaOffered: true })

  // Backward-compatible 2-arg call keeps cuda=false; 3-arg call pre-selects CUDA only when recommended + offered.
  assert.equal(initialWizardSelection(invWithCuda, 'surya').cuda, false)
  assert.equal(initialWizardSelection(invWithCuda, 'surya', nvAdvice).cuda, true)
  assert.equal(initialWizardSelection(invWithCuda, 'surya', nvAdvice).surya, true)
  assert.equal(initialWizardSelection(invWithCuda, 'surya', nvAdvice).ocr, false)
  assert.equal(initialWizardSelection(invWithoutCuda, 'surya', nvAdvice).cuda, false)
  assert.equal(initialWizardSelection(invWithCuda, 'surya', amdAdvice).cuda, false)

  // Installed CUDA or saved Granite preference are never overridden.
  const installedCuda = makeInventory({ layout: { installed: true }, ocr: { installed: true }, cuda: { installed: true } })
  const keepInstalled = initialWizardSelection(installedCuda, 'granite_docling_v2_2b', nvAdvice)
  assert.deepEqual(keepInstalled, { layout: false, surya: false, ocr: true, table: false, embedding: false, support: false, rapidocr: false, cuda: false })

  // Touched guard: late-arriving hardware pre-selects CUDA ONLY if user did not touch CUDA checkbox.
  const untouched = applyLateHardwareAdvice({ layout: true, surya: true, ocr: false, cuda: false }, {}, invWithCuda, nvAdvice)
  assert.equal(untouched.cuda, true)
  const userUnchecked = applyLateHardwareAdvice(
    { layout: true, surya: true, ocr: false, cuda: false },
    { cuda: true },
    invWithCuda,
    nvAdvice,
  )
  assert.equal(userUnchecked.cuda, false)

  // SetupWizard Step 2 renders This computer, disclosures (repo/revision/expanded), fit badges, and AMD/Apple notices.
  const wizNvidia = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }),
    makeWorkspace({
      modelInventory: invWithCuda,
      cuda: { repo: 'free/cuda-runtime', revision: 'a'.repeat(40), size: 100_000_000, expanded: 250_000_000, installed: false },
    }),
    '',
    { hardware: nvidiaReport },
  )
  assert.match(wizNvidia, /This computer/)
  assert.match(wizNvidia, /Checked locally only/)
  assert.match(wizNvidia, /NVIDIA GeForce RTX 4070 \(12 GiB\) · 32 GiB RAM/)
  assert.match(wizNvidia, /Fits this GPU/)
  assert.match(wizNvidia, /Source &amp; version details/)
  assert.match(wizNvidia, /datalab-to\/surya-ocr-2/)
  assert.match(wizNvidia, new RegExp(models.surya.revision))
  assert.match(wizNvidia, /free\/cuda-runtime/)
  assert.match(wizNvidia, /Installed size:/)

  const wizAmd = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }),
    makeWorkspace({ modelInventory: invWithCuda }),
    '',
    { hardware: amdReport },
  )
  assert.match(wizAmd, /AMD GPU detected — FREE uses CPU processing on AMD GPUs in this release; Surya 2 is recommended/)

  const wizMac = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'select' }),
    makeWorkspace({ modelInventory: invWithoutCuda }),
    '',
    { hardware: macReport },
  )
  assert.match(wizMac, /Apple Silicon GPU acceleration is built in — no download needed/)

  // Models renders This computer + Check again button + non-invasive Surya 2 suggestion after Granite gpu_low_memory/gpu_oom.
  const graniteOomSources = [
    {
      id: 'src-1',
      documentId: 'doc-1',
      projectId: 'proj-1',
      name: 'dense.pdf',
      generation: 'g1',
      sha256: 'a'.repeat(64),
      digest: 'b'.repeat(64),
      info: {
        layout: { model: 'heron', device: 'cuda:0' },
        ocr: { model: models.ocr.repo, device: 'cpu', fallback: 'gpu_low_memory' },
        incompletePages: [],
      },
    },
  ]
  assert.equal(shouldSuggestSuryaFallback(graniteOomSources, 'granite_docling_v2_2b'), true)
  assert.equal(shouldSuggestSuryaFallback(graniteOomSources, 'surya'), false)
  assert.equal(
    shouldSuggestSuryaFallback(
      [{ ...graniteOomSources[0], info: { ...graniteOomSources[0].info, ocr: { model: models.surya.repo, device: 'cpu', fallback: 'gpu_oom' } } }],
      'granite_docling_v2_2b',
    ),
    false,
  )

  const modelsHtml = renderWithSession(
    React.createElement(Models),
    makeWorkspace({
      modelInventory: invWithCuda,
      preferences: { setupWizard: { completed: true, skipped: false }, ocrModel: 'granite_docling_v2_2b', ocrModelChosen: true, wizardNeeded: false },
      sources: graniteOomSources,
    }),
    '',
    { hardware: nvidiaReport, refreshHardware: async () => {} },
  )
  assert.match(modelsHtml, /This computer/)
  assert.match(modelsHtml, /Check again/)
  assert.match(modelsHtml, /Switch to Surya 2/)
  assert.match(modelsHtml, /Fits this GPU/)

  // Hardware fallback explanations keep updated cpu_only wording and gpu_low_memory explanation.
  const cpuFallback = explainFallback('cpu_only')
  const oomFallback = explainFallback('gpu_low_memory')
  assert.match(cpuFallback, /This step ran on the CPU\./)
  assert.doesNotMatch(cpuFallback, /No compatible GPU was available/)
  assert.match(oomFallback, /Not enough free GPU memory was available\. This step ran on the CPU\./)
})

function makeCodexRuntime(overrides: Partial<CodexRuntimeSnapshot> = {}): CodexRuntimeSnapshot {
  return {
    state: 'not_installed',
    supported: true,
    requiredVersion: '0.178.0',
    offer: {
      id: '0.178.0:x86_64-pc-windows-msvc:340f10be484b461023ebec5a315b27a4de4a770f109efe997c1e301939911b4a',
      sourceLabel: 'OpenAI · GitHub Releases',
      archiveBytes: 158_000_000,
      installedBytes: 477_000_000,
      requiredFreeBytes: 793_000_000,
      license: 'Apache-2.0',
      ripgrepLicense: 'MIT OR Unlicense',
    },
    partialBytes: 0,
    inUse: false,
    ...overrides,
  }
}

test('Codex on-demand UI: error messages, all 7 runtime states, explicit install/remove confirmations, gating, saved connection badge, and wizard lock', () => {
  // All 15 codex_* runtime error codes produce actionable English copy.
  for (const code of [
    'codex_not_installed',
    'codex_update_required',
    'codex_corrupted',
    'codex_unsupported_target',
    'codex_runtime_busy',
    'codex_offer_changed',
    'codex_download_failed',
    'codex_download_timeout',
    'codex_source_rejected',
    'codex_integrity_failed',
    'codex_archive_invalid',
    'codex_disk_full',
    'codex_unsafe_path',
    'codex_platform_blocked',
    'codex_remove_failed',
  ] as const) {
    const msg = explain(code)
    assert.notEqual(msg, 'Check the inputs and try again.', `Missing explain() message for ${code}`)
    assert.doesNotMatch(msg, /Reinstall FREE/i)
  }

  // Helper checks across states.
  assert.equal(isCodexRuntimeBusy(makeCodexRuntime({ state: 'downloading' })), true)
  assert.equal(isCodexRuntimeBusy(makeCodexRuntime({ state: 'verifying' })), true)
  assert.equal(isCodexRuntimeBusy(makeCodexRuntime({ state: 'ready' })), false)
  assert.equal(codexOperationLabel('download'), 'Downloading Codex CLI…')
  assert.equal(codexOperationLabel('extract'), 'Extracting and verifying files…')
  assert.equal(codexOperationLabel('publish'), 'Finalizing installation…')
  assert.equal(codexInstallActionLabel(makeCodexRuntime({ state: 'not_installed' })), 'Download Codex CLI')
  assert.equal(codexInstallActionLabel(makeCodexRuntime({ state: 'not_installed', partialBytes: 42_000_000 })), 'Resume Codex CLI download')
  assert.equal(codexInstallActionLabel(makeCodexRuntime({ state: 'update_required', installedVersion: '0.170.0' })), 'Update Codex CLI')
  assert.equal(codexInstallActionLabel(makeCodexRuntime({ state: 'corrupted' })), 'Repair Codex CLI')
  assert.equal(codexInstallActionLabel(makeCodexRuntime({ state: 'error', errorCode: 'codex_download_timeout' })), 'Retry Codex CLI download')
  assert.equal(codexRuntimeStatusMeta(makeCodexRuntime({ supported: false, offer: null })).label, 'Unsupported')

  // 1. Not installed + explicit install confirmation panel.
  const notInstalledRuntime = makeCodexRuntime({ state: 'not_installed' })
  const notInstalledHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, { runtime: notInstalledRuntime }),
  )
  assert.match(notInstalledHtml, /Codex CLI runtime/)
  assert.match(notInstalledHtml, /Not installed/)
  assert.match(notInstalledHtml, /Download Codex CLI/)
  assert.doesNotMatch(notInstalledHtml, /Reinstall FREE/i)

  const confirmInstallHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, { runtime: notInstalledRuntime, initialConfirmInstall: true }),
  )
  assert.match(confirmInstallHtml, /Confirm optional Codex CLI download/)
  assert.match(confirmInstallHtml, /OpenAI · GitHub Releases/)
  assert.match(confirmInstallHtml, /158 MB/)
  assert.match(confirmInstallHtml, /477 MB/)
  assert.match(confirmInstallHtml, /793 MB/)
  assert.match(confirmInstallHtml, /Apache-2\.0/)
  assert.match(confirmInstallHtml, /MIT OR Unlicense/)
  assert.match(confirmInstallHtml, /does not open a sign-in flow or send any documents/)
  assert.match(confirmInstallHtml, /Confirm download/)

  // 2. Downloading (determinate) vs extracting/publishing (indeterminate).
  const downloadingHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({
        state: 'downloading',
        operation: { phase: 'download', bytes: 79_000_000, total: 158_000_000, canCancel: true },
      }),
    }),
  )
  assert.match(downloadingHtml, /<progress[^>]*aria-label="Codex CLI download progress"[^>]*value="79000000"[^>]*max="158000000"/)
  assert.match(downloadingHtml, /50%/)
  assert.match(downloadingHtml, /<button[^>]*type="button"[^>]*>Cancel download<\/button>/)

  const publishHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({
        state: 'verifying',
        operation: { phase: 'publish', bytes: 477_000_000, total: 477_000_000, canCancel: false },
      }),
    }),
  )
  assert.match(publishHtml, /Finalizing installation…/)
  assert.match(publishHtml, /<progress[^>]*aria-label="Finalizing installation…"/)
  assert.doesNotMatch(publishHtml, /<progress[^>]*value=/)
  assert.match(publishHtml, /<button[^>]*disabled=""[^>]*>Cancel download<\/button>/)

  // 3. Verifying state (cancellable verify_archive vs non-cancellable standalone verify).
  const verifyingHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({
        state: 'verifying',
        operation: { phase: 'verify_archive', bytes: 477_000_000, total: 477_000_000, canCancel: true },
      }),
    }),
  )
  assert.match(verifyingHtml, /Verifying archive SHA-256…/)
  assert.match(verifyingHtml, /<button[^>]*type="button"[^>]*>Cancel download<\/button>/)

  // 4. Ready state: Verify, Remove, inUse lock, and Remove confirmation panel.
  const readyRuntime = makeCodexRuntime({ state: 'ready', installedVersion: '0.178.0' })
  const readyHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, { runtime: readyRuntime, initialVerifyResult: 'valid' }),
  )
  assert.match(readyHtml, /Installed/)
  assert.match(readyHtml, /Codex CLI integrity verified \(SHA-256 matched\)\./)
  assert.match(readyHtml, /Verify Codex CLI/)
  assert.match(readyHtml, /Remove Codex CLI/)

  const inUseHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, { runtime: makeCodexRuntime({ state: 'ready', installedVersion: '0.178.0', inUse: true }) }),
  )
  assert.match(inUseHtml, /currently in use/)
  assert.match(inUseHtml, /<button[^>]*disabled=""[^>]*>Remove Codex CLI<\/button>/)

  const confirmRemoveHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, { runtime: readyRuntime, initialConfirmRemove: true }),
  )
  assert.match(confirmRemoveHtml, /system keychain sign-in remain separate/)
  assert.match(confirmRemoveHtml, /Sign out and remove/)
  assert.match(confirmRemoveHtml, /Remove binaries/)

  // 5. Update required, corrupted, error, unsupported states.
  const updateHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({ state: 'update_required', installedVersion: '0.170.0', errorCode: 'codex_update_required' }),
    }),
  )
  assert.match(updateHtml, /Update required/)
  assert.match(updateHtml, /Installed v0\.170\.0/)
  assert.match(updateHtml, /Update Codex CLI/)
  assert.match(updateHtml, /Remove Codex CLI/)

  const corruptedHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({ state: 'corrupted', installedVersion: '0.178.0', errorCode: 'codex_corrupted' }),
    }),
  )
  assert.match(corruptedHtml, /Integrity error/)
  assert.match(corruptedHtml, /Repair Codex CLI/)

  const errorHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({ state: 'error', errorCode: 'codex_disk_full' }),
    }),
  )
  assert.match(errorHtml, /Not enough free disk space/)
  assert.match(errorHtml, /Retry Codex CLI download/)

  const unsupportedHtml = renderWithSession(
    React.createElement(CodexRuntimeCard, {
      runtime: makeCodexRuntime({ supported: false, offer: null, errorCode: 'codex_unsupported_target' }),
    }),
  )
  assert.match(unsupportedHtml, /not available for this operating system or architecture/)
  assert.doesNotMatch(unsupportedHtml, /Download Codex CLI/)

  // 6. NewConnection gating: hides CodexAuthSection and disables select/submit when runtime is not_installed.
  const readyCatalog: CodexCatalogResult = {
    status: 'ready',
    models: [{ id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', isDefault: true }],
  }
  assert.equal(canSubmitConnection('codex-cli', { phase: 'done', result: readyCatalog }, 'gpt-5.2-codex', false), false)
  assert.equal(canSubmitConnection('codex-cli', { phase: 'done', result: readyCatalog }, 'gpt-5.2-codex', true), true)

  const gatedNewConnHtml = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: readyCatalog },
      initialModel: 'gpt-5.2-codex',
    }),
    makeWorkspace({ codexRuntime: notInstalledRuntime }),
  )
  assert.match(gatedNewConnHtml, /Codex CLI runtime/)
  assert.match(gatedNewConnHtml, /Install Codex CLI first/)
  assert.match(gatedNewConnHtml, /<button[^>]*type="submit"[^>]*disabled=""/)
  assert.doesNotMatch(gatedNewConnHtml, /Sign in with Codex/)

  // When runtime is ready, both CodexRuntimeCard and CodexAuthSection render.
  const readyNewConnHtml = renderWithSession(
    React.createElement(NewConnection, {
      initialProvider: 'codex-cli',
      initialCatalog: { phase: 'done', result: { status: 'unauthenticated', models: [] } },
      initialAuth: { state: 'unauthenticated' },
    }),
    makeWorkspace({ codexRuntime: readyRuntime }),
  )
  assert.match(readyNewConnHtml, /Codex CLI runtime/)
  assert.match(readyNewConnHtml, /Sign in with Codex/)

  // 7. Connections dialog exposes Optional Codex CLI runtime when OpenAI is selected, and avoids duplicates on codex-cli.
  const openAiConnsHtml = renderWithSession(
    React.createElement(Connections, { initialProvider: 'openai' }),
    makeWorkspace({ codexRuntime: readyRuntime }),
  )
  assert.match(openAiConnsHtml, /Optional Codex CLI runtime/)
  assert.match(openAiConnsHtml, /Remove Codex CLI/)

  const codexConnsHtml = renderWithSession(
    React.createElement(Connections, { initialProvider: 'codex-cli' }),
    makeWorkspace({ codexRuntime: readyRuntime }),
  )
  assert.doesNotMatch(codexConnsHtml, /Optional Codex CLI runtime/)
  assert.equal((codexConnsHtml.match(/Codex CLI runtime/g) ?? []).length, 1)
  assert.equal(renderWithSession(React.createElement(CodexRuntimeSection), makeWorkspace({ codexRuntime: null })), '')

  // 8. SavedConnectionsSection flags saved codex-cli connections when runtime is missing/outdated and disables Test connection.
  assert.equal(savedCodexRuntimeBadge(readyRuntime), null)
  assert.equal(savedCodexRuntimeBadge(notInstalledRuntime)?.label, 'Runtime not installed')
  assert.equal(savedCodexRuntimeBadge(makeCodexRuntime({ state: 'update_required' }))?.label, 'Runtime update required')
  const savedMissingCodexHtml = renderWithSession(
    React.createElement(SavedConnectionsSection),
    makeWorkspace({
      codexRuntime: notInstalledRuntime,
      connections: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          provider: 'codex-cli',
          model: 'gpt-5.2-codex',
          baseUrl: 'codex://local',
          credential: 'none',
          contextTokens: 128000,
          maxTokens: 8192,
        },
      ],
    }),
  )
  assert.match(savedMissingCodexHtml, /Runtime not installed/)
  assert.match(savedMissingCodexHtml, /<button[^>]*disabled=""[^>]*>Test connection<\/button>/)

  // 9. SetupWizard disables Close / Skip for now while Codex runtime is downloading or verifying,
  //    and keeps CodexRuntimeCard + Cancel download visible even if Provider is switched to OpenAI.
  assert.equal(isWizardDismissDisabled(false, false, '', true), true)
  const downloadingCodexRuntime = makeCodexRuntime({
    state: 'downloading',
    operation: { phase: 'download', bytes: 10_000_000, total: 158_000_000, canCancel: true },
  })
  const wizardDownloadingCodexHtml = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'account' }),
    makeWorkspace({ codexRuntime: downloadingCodexRuntime }),
  )
  assert.match(wizardDownloadingCodexHtml, /<button[^>]*disabled=""[^>]*>Close<\/button>/)
  assert.match(wizardDownloadingCodexHtml, /<button[^>]*disabled=""[^>]*>Skip for now<\/button>/)

  const wizardOpenAiWhileCodexDownloading = renderWithSession(
    React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'account', initialProvider: 'openai' }),
    makeWorkspace({ codexRuntime: downloadingCodexRuntime }),
  )
  assert.match(wizardOpenAiWhileCodexDownloading, /Codex CLI runtime/)
  assert.match(wizardOpenAiWhileCodexDownloading, /Cancel download/)
  assert.match(wizardOpenAiWhileCodexDownloading, /Finish or cancel the Codex CLI operation/)

  // 10. Models panel links to Configure models for optional Codex CLI management.
  const modelsNoteHtml = renderWithSession(React.createElement(Models), makeWorkspace())
  assert.match(modelsNoteHtml, /Optional Codex CLI runtime is managed separately in Configure models\./)
  assert.match(modelsNoteHtml, /<button[^>]*type="button"[^>]*>Configure models<\/button>/)
})

test('Codex runtime flows, auth-generation submit guard, destination() availability, and standalone verify preservation', async () => {
  // installCodexRuntimeFlow sends confirmed offerId and synchronously passes snapshot to applySnapshot.
  const calls: Array<{ method: string; params: unknown }> = []
  let applied: CodexRuntimeSnapshot | undefined
  const downloadingSnap = makeCodexRuntime({
    state: 'downloading',
    operation: { phase: 'download', bytes: 0, total: 158_000_000, canCancel: true },
  })
  const flowInvoke = async <T>(method: string, params: object = {}) => {
    calls.push({ method, params })
    if (method === 'codexRuntimeInstall') return downloadingSnap as T
    if (method === 'codexRuntimeCancel') return { cancelled: true } as T
    if (method === 'codexRuntimeVerify') return { valid: true, state: 'ready' } as T
    if (method === 'codexLogout') return { state: 'unauthenticated' } as T
    if (method === 'codexRuntimeRemove') return { removed: true } as T
    return null as T
  }

  const snap = await installCodexRuntimeFlow(flowInvoke, 'offer-1', s => { applied = s })
  assert.deepEqual(calls[0], { method: 'codexRuntimeInstall', params: { offerId: 'offer-1', confirmed: true } })
  assert.equal(snap.state, 'downloading')
  assert.equal(applied?.state, 'downloading')

  // cancelCodexRuntimeFlow distinguishes cancelled: true vs cancelled: false.
  const cancelOk = await cancelCodexRuntimeFlow(flowInvoke)
  assert.equal(cancelOk.cancelled, true)
  assert.match(cancelOk.notice, /Cancelling/)
  const cancelLate = await cancelCodexRuntimeFlow(async <T>() => ({ cancelled: false }) as T)
  assert.equal(cancelLate.cancelled, false)
  assert.match(cancelLate.notice, /could not be cancelled/)

  // verifyCodexRuntimeFlow maps valid, corrupted, and codex_platform_blocked accurately.
  const verifyOk = await verifyCodexRuntimeFlow(flowInvoke)
  assert.equal(verifyOk.result.valid, true)
  assert.equal(verifyOk.feedback.tone, 'status')
  const verifyBlocked = await verifyCodexRuntimeFlow(
    async <T>() => ({ valid: false, state: 'error', errorCode: 'codex_platform_blocked' }) as T,
  )
  assert.equal(verifyBlocked.result.valid, false)
  assert.equal(verifyBlocked.feedback.tone, 'alert')
  assert.match(verifyBlocked.feedback.text, /operating system blocked Codex CLI/)

  // removeCodexRuntimeFlow: signOut succeeds + remove succeeds.
  const events: string[] = []
  const rmSigned = await removeCodexRuntimeFlow(flowInvoke, {
    signOut: true,
    onSignedOut: () => events.push('signedOut'),
    onRemoved: () => events.push('removed'),
  })
  assert.equal(rmSigned.signedOut, true)
  assert.equal(rmSigned.removed, true)
  assert.deepEqual(events, ['signedOut', 'removed'])

  // removeCodexRuntimeFlow: signOut succeeds, then remove fails -> onSignedOut MUST still have fired.
  const partialEvents: string[] = []
  await assert.rejects(
    removeCodexRuntimeFlow(
      async <T>(method: string) => {
        if (method === 'codexLogout') return { state: 'unauthenticated' } as T
        throw Error('codex_runtime_busy')
      },
      {
        signOut: true,
        onSignedOut: () => partialEvents.push('signedOut'),
        onRemoved: () => partialEvents.push('removed'),
      },
    ),
    /codex_runtime_busy/,
  )
  assert.deepEqual(partialEvents, ['signedOut'])

  // removeCodexRuntimeFlow handles { removed: false } honestly.
  const rmNoop = await removeCodexRuntimeFlow(async <T>() => ({ removed: false }) as T, { signOut: false })
  assert.equal(rmNoop.removed, false)
  assert.match(rmNoop.notice, /No local Codex CLI files/)

  // Submit guard blocks stale catalog while auth is pending or busy.
  const readyCatalog: CodexCatalogResult = {
    status: 'ready',
    models: [{ id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', isDefault: true }],
  }
  assert.equal(canSubmitConnection('codex-cli', { phase: 'done', result: readyCatalog }, 'gpt-5.2-codex', true, 'pending', false), false)
  assert.equal(canSubmitConnection('codex-cli', { phase: 'done', result: readyCatalog }, 'gpt-5.2-codex', true, 'authenticated', true), false)
  assert.equal(canSubmitConnection('codex-cli', { phase: 'done', result: readyCatalog }, 'gpt-5.2-codex', true, 'authenticated', false), true)

  // Standalone verify & devFallbackAvailable preserve usability; missing runtime blocks destination() and Template admission.
  assert.equal(
    isCodexRuntimeUsable(makeCodexRuntime({
      state: 'verifying',
      installedVersion: '0.178.0',
      operation: { phase: 'verify', bytes: 0, total: 477_000_000, canCancel: false },
    })),
    true,
  )
  assert.equal(isCodexRuntimeUsable(makeCodexRuntime({ state: 'not_installed', devFallbackAvailable: true })), true)
  assert.equal(isCodexRuntimeUsable(makeCodexRuntime({ state: 'not_installed' })), false)

  const codexTarget = {
    id: '11111111-1111-4111-8111-111111111111',
    provider: 'codex-cli' as const,
    model: 'gpt-5.2-codex',
    baseUrl: 'codex://local',
    credential: 'none' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const wsMissingCodex = makeWorkspace({
    codexRuntime: makeCodexRuntime({ state: 'not_installed' }),
    connections: [codexTarget],
    roles: { chat: undefined, schema: undefined, extract: codexTarget },
  })
  assert.equal(isCodexTargetUnavailable(wsMissingCodex, codexTarget), true)
  assert.equal(destination(wsMissingCodex, 'extract'), undefined)

  const wsReadyCodex = makeWorkspace({
    codexRuntime: makeCodexRuntime({ state: 'ready', installedVersion: '0.178.0' }),
    connections: [codexTarget],
    roles: { chat: undefined, schema: undefined, extract: codexTarget },
  })
  assert.equal(isCodexTargetUnavailable(wsReadyCodex, codexTarget), false)
  assert.deepEqual(destination(wsReadyCodex, 'extract'), codexTarget)

  const runBlockedByCodex = computeRunAvailability({
    schemaSnap: {
      view: 'editing',
      draft: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] },
      draftVersion: 1,
      replacementVersion: 0,
      save: null,
      history: { status: 'idle', revisions: [], error: null },
      extractionSchemaId: null,
      currentRevisionNumber: 1,
      extractableSchemaRevisionId: 'rev-1',
      creatingFromRevisionId: null,
      previewingRevisionId: null,
      historicalPreview: null,
      sourceCoverage: null,
      recordScope: 'records',
      input: null,
      editingBlockedReason: null,
      useBlockedReason: null,
      generating: false,
      generationError: null,
      cancellationError: null,
    },
    hasPendingProposal: false,
    hasExtractTarget: false,
    codexUnavailable: true,
    openSourceJob: false,
    savingForRun: false,
    readOnly: false,
    latestActive: false,
  })
  assert.equal(runBlockedByCodex.canRunFromChat, false)
  assert.match(runBlockedByCodex.extractUnavailableReason ?? '', /Install or repair Codex CLI in Configure models\./)
})

test('Connections: changing Base URL clears entered API key and discovered models so endpoint A key is never sent to endpoint B', async () => {
  // Simulate entering endpoint A + API key A + discovering models for A.
  const password = { value: 'sk-endpoint-A-secret' }
  const remember = { checked: true }
  const keyTargetUrl = { current: 'https://endpoint-a.example/v1' }
  const httpModelsGen = { current: 1 }
  let httpModels: { phase: string; models?: { id: string }[]; message?: string } = {
    phase: 'done',
    models: [{ id: 'model-from-a' }],
  }
  let httpModel = 'model-from-a'
  let manualModelMode = true

  // Key matches endpoint A before URL change.
  assert.equal(
    resolveEndpointApiKey('openai-compatible', 'https://endpoint-a.example/v1', keyTargetUrl.current, password.value),
    'sk-endpoint-A-secret',
  )
  // Even before onChange clears password, resolveEndpointApiKey refuses to send A's key to endpoint B!
  assert.equal(
    resolveEndpointApiKey('openai-compatible', 'https://endpoint-b.example/v1', keyTargetUrl.current, password.value),
    undefined,
  )

  // Changing Base URL from A to B invokes resetEndpointCredentialsAndModels: clears key, remember, models, and bumps generation.
  resetEndpointCredentialsAndModels({
    password,
    remember,
    keyTargetUrl,
    httpModelsGen,
    setHttpModels: next => { httpModels = next },
    setHttpModel: next => { httpModel = next },
    setManualModelMode: next => { manualModelMode = next },
  })

  assert.equal(password.value, '')
  assert.equal(remember.checked, false)
  assert.equal(keyTargetUrl.current, '')
  assert.equal(httpModelsGen.current, 2)
  assert.deepEqual(httpModels, { phase: 'idle' })
  assert.equal(httpModel, '')
  assert.equal(manualModelMode, false)

  // Clicking Fetch models on endpoint B sends NO apiKey (never endpoint A's key).
  const fetchCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const bKey = resolveEndpointApiKey('openai-compatible', 'https://endpoint-b.example/v1', keyTargetUrl.current, password.value)
  await fetchHttpModels(
    async <T>(method: string, params: object = {}) => {
      fetchCalls.push({ method, params: params as Record<string, unknown> })
      return [{ id: 'model-from-b' }] as T
    },
    { providerId: 'openai-compatible', baseUrl: 'https://endpoint-b.example/v1', apiKey: bKey },
    httpModel,
  )
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0]!.method, 'listModels')
  assert.equal(fetchCalls[0]!.params.baseUrl, 'https://endpoint-b.example/v1')
  assert.equal('apiKey' in fetchCalls[0]!.params, false)

  // OpenAI provider (fixed endpoint) keeps its entered key normally.
  assert.equal(
    resolveEndpointApiKey('openai', undefined, '', 'sk-openai-key'),
    'sk-openai-key',
  )
})

test('Round 2 MEDIUM #9: Choose from list syncs httpModel to the displayed dropdown option so save never submits a stale manual ID', async () => {
  assert.equal(resolveHttpDropdownModel([{ id: 'model-a' }, { id: 'model-b' }], 'manual-c'), 'model-a')
  assert.equal(resolveHttpDropdownModel([{ id: 'model-a' }, { id: 'model-b' }], 'model-b'), 'model-b')
  assert.equal(resolveHttpDropdownModel([], 'manual-c'), 'manual-c')

  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    FormData: globalThis.FormData,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  const submittedSpecs: Array<Record<string, unknown>> = []
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string; params?: Record<string, unknown> } = {}) => {
      if (cmd !== 'api') return null
      if (args.method === 'keyring') return 'missing'
      if (args.method === 'listModels') return [{ id: 'model-a' }, { id: 'model-b' }]
      if (args.method === 'addConnection') {
        submittedSpecs.push(args.params ?? {})
        return {
          id: '11111111-1111-4111-8111-111111111111',
          provider: 'openai',
          model: String(args.params?.model ?? ''),
          baseUrl: 'https://api.openai.com/v1',
          credential: 'session',
          contextTokens: 128000,
          maxTokens: 8192,
        }
      }
      if (args.method === 'assign') return null
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }

  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    FormData: win.FormData,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')
    descriptor?.set?.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
    el.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              busy: '',
              error: '',
              notice: '',
              work: async (_label, op) => {
                await op()
                return true
              },
              connect: () => {},
            },
          },
          React.createElement(NewConnection, {
            initialProvider: 'openai',
            initialModel: '',
          }),
        ),
      )
    })

    // 1. Enter API key and fetch models, then switch to manual input and type model C.
    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === text)
    const keyInput = container.querySelector('input[name="key"]') as HTMLInputElement | null
    assert.ok(keyInput)
    await React.act(async () => { setInputValue(keyInput, 'sk-test-key') })

    const fetchBtn = findButton('Fetch models')
    assert.ok(fetchBtn)
    await React.act(async () => {
      fetchBtn.click()
      await Promise.resolve()
    })

    const manualBtn = findButton('Enter manually')
    assert.ok(manualBtn)
    await React.act(async () => { manualBtn.click() })

    const modelInput = container.querySelector('input[name="model"]') as HTMLInputElement | null
    assert.ok(modelInput)
    await React.act(async () => { setInputValue(modelInput, 'manual-c') })

    // 2. Click "Choose from list" and immediately submit without changing the dropdown.
    const listBtn = findButton('Choose from list')
    assert.ok(listBtn)
    await React.act(async () => { listBtn.click() })

    const selectEl = container.querySelector('select[name="model"]') as HTMLSelectElement | null
    assert.ok(selectEl)
    assert.equal(selectEl.value, 'model-a')

    const form = container.querySelector('form')!
    await React.act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    // 3. Saved connection MUST use displayed dropdown option 'model-a', NEVER stale 'manual-c'.
    assert.equal(submittedSpecs.length, 1)
    assert.equal(submittedSpecs[0]!.model, 'model-a')
  } finally {
    await React.act(async () => {
      root.unmount()
    })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      HTMLInputElement: savedGlobals.HTMLInputElement,
      HTMLSelectElement: savedGlobals.HTMLSelectElement,
      FormData: savedGlobals.FormData,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Round 3 LOW #21: in-flight HTTP model discovery never overwrites a model ID the user typed while discovery ran', async () => {
  // Pure helper checks (populated list, empty list, and failed discovery).
  assert.deepEqual(
    applyHttpDiscoveryResult({
      state: { phase: 'done', models: [{ id: 'model-x' }, { id: 'model-y' }] },
      discoveredModel: 'model-x',
      currentModel: 'manual-b',
      userEditedDuringFetch: true,
    }),
    { nextModel: null, manualMode: true },
  )
  assert.deepEqual(
    applyHttpDiscoveryResult({
      state: { phase: 'done', models: [] },
      discoveredModel: 'model-a',
      currentModel: 'manual-b',
      userEditedDuringFetch: true,
    }),
    { nextModel: null, manualMode: true },
  )
  assert.deepEqual(
    applyHttpDiscoveryResult({
      state: { phase: 'error', message: 'Network error' },
      discoveredModel: 'model-a',
      currentModel: 'manual-b',
      userEditedDuringFetch: false,
    }),
    { nextModel: null, manualMode: true },
  )

  // Real React 19 + JSDOM test of NewConnection during in-flight discovery.
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    FormData: globalThis.FormData,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  let resolveListModels!: (models: { id: string }[]) => void
  const listModelsPromise = new Promise<{ id: string }[]>(resolve => { resolveListModels = resolve })
  const submittedSpecs: Array<Record<string, unknown>> = []
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string; params?: Record<string, unknown> } = {}) => {
      if (cmd !== 'api') return null
      if (args.method === 'keyring') return 'missing'
      if (args.method === 'listModels') return listModelsPromise
      if (args.method === 'addConnection') {
        submittedSpecs.push(args.params ?? {})
        return { id: 'conn-new', provider: 'openai', model: args.params?.model ?? '' }
      }
      if (args.method === 'assign') return null
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    FormData: win.FormData,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')
    descriptor?.set?.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
    el.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              busy: '',
              error: '',
              notice: '',
              work: async (_label, op) => {
                await op()
                return true
              },
              connect: () => {},
            },
          },
          React.createElement(NewConnection, {
            initialProvider: 'openai',
            initialModel: 'model-a',
          }),
        ),
      )
    })

    const findButton = (text: string) =>
      [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === text)
    const keyInput = container.querySelector('input[name="key"]') as HTMLInputElement
    await React.act(async () => { setInputValue(keyInput, 'sk-test-key') })

    // 1. Click "Fetch models" while model-a is in the input.
    const fetchBtn = findButton('Fetch models')!
    await React.act(async () => { fetchBtn.click() })

    // 2. While discovery is still in flight, user manually types 'manual-b'.
    const modelInput = container.querySelector('input[name="model"]') as HTMLInputElement
    await React.act(async () => { setInputValue(modelInput, 'manual-b') })
    assert.equal(modelInput.value, 'manual-b')

    // 3. Discovery resolves with ['model-x', 'model-y']: MUST NOT overwrite 'manual-b' or force dropdown over it!
    await React.act(async () => {
      resolveListModels([{ id: 'model-x' }, { id: 'model-y' }])
      await listModelsPromise
      await Promise.resolve()
    })
    const modelInputAfter = container.querySelector('input[name="model"]') as HTMLInputElement | null
    assert.ok(modelInputAfter)
    assert.equal(modelInputAfter.value, 'manual-b')

    // 4. Submitting saves 'manual-b'.
    const form = container.querySelector('form')!
    await React.act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    assert.equal(submittedSpecs.length, 1)
    assert.equal(submittedSpecs[0]!.model, 'manual-b')
  } finally {
    await React.act(async () => {
      root.unmount()
    })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      HTMLInputElement: savedGlobals.HTMLInputElement,
      HTMLSelectElement: savedGlobals.HTMLSelectElement,
      FormData: savedGlobals.FormData,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Round 4 LOW #19 & #20: changing API key invalidates in-flight HTTP discovery and role selectors label fallback accurately instead of None', async () => {
  // Clearing Chat removes the Assistant assignment.
  const targetA = {
    id: 'conn-chat',
    provider: 'openai' as const,
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session' as const,
    contextTokens: 32000,
    maxTokens: 4096,
  }
  const targetB = {
    ...targetA,
    id: 'conn-extract',
    model: 'gpt-4o',
  }
  const wsAssigned = makeWorkspace({
    connections: [targetA, targetB],
    roles: { chat: targetA, extract: targetB, schema: targetA },
  })
  assert.equal(roleFallbackSource(wsAssigned, 'chat').kind, 'none')
  assert.equal(roleFallbackSource(wsAssigned, 'schema').kind, 'chat')
  assert.equal(roleFallbackSource(wsAssigned, 'extract').kind, 'none')

  const rolesMarkup = renderWithSession(React.createElement(RoleAssignmentsSection), wsAssigned)
  assert.match(rolesMarkup, /aria-label="Chat"[^>]*><option value="">None<\/option>/)
  assert.match(rolesMarkup, /aria-label="Template suggestions"[^>]*><option value="">Follows Chat<\/option>/)
  assert.match(rolesMarkup, /aria-label="Extraction"[^>]*><option value="">None<\/option>/)

  // LOW #19: Start HTTP discovery with account A key, replace key with account B mid-flight -> A's models are discarded.
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    FormData: globalThis.FormData,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  let resolveListModels!: (models: { id: string }[]) => void
  const listModelsPromise = new Promise<{ id: string }[]>(resolve => { resolveListModels = resolve })
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string } = {}) => {
      if (cmd !== 'api') return null
      if (args.method === 'keyring') return 'missing'
      if (args.method === 'listModels') return listModelsPromise
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    FormData: win.FormData,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')
    descriptor?.set?.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
    el.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              busy: '',
              error: '',
              notice: '',
              work: async () => true,
              connect: () => {},
            },
          },
          React.createElement(NewConnection, {
            initialProvider: 'openai',
            initialModel: '',
          }),
        ),
      )
    })

    const keyInput = container.querySelector('input[name="key"]') as HTMLInputElement
    await React.act(async () => { setInputValue(keyInput, 'sk-account-A') })

    const fetchBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Fetch models')!
    await React.act(async () => { fetchBtn.click() })

    // Replace API key with account B while account A's discovery is still in flight.
    await React.act(async () => { setInputValue(keyInput, 'sk-account-B') })

    // Account A's discovery resolves late: MUST be discarded (no dropdown, no model-from-A selected).
    await React.act(async () => {
      resolveListModels([{ id: 'account-a-only-model' }])
      await listModelsPromise
      await Promise.resolve()
    })
    assert.equal(container.querySelector('select[name="model"]'), null)
    const modelInput = container.querySelector('input[name="model"]') as HTMLInputElement | null
    assert.ok(modelInput)
    assert.equal(modelInput.value, '')
  } finally {
    await React.act(async () => {
      root.unmount()
    })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      HTMLInputElement: savedGlobals.HTMLInputElement,
      HTMLSelectElement: savedGlobals.HTMLSelectElement,
      FormData: savedGlobals.FormData,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Connections: programmatic clear() on form invalidation cancels in-flight HTTP model discovery (Round 5 LOW #18)', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis & { __TAURI_INTERNALS__?: Record<string, unknown> }
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    FormData: globalThis.FormData,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  let resolveListModels!: (models: { id: string }[]) => void
  const listModelsPromise = new Promise<{ id: string }[]>(resolve => { resolveListModels = resolve })
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string } = {}) => {
      if (cmd !== 'api') return null
      if (args.method === 'keyring') return 'missing'
      if (args.method === 'listModels') return listModelsPromise
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    FormData: win.FormData,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')
    descriptor?.set?.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
    el.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              busy: '',
              error: '',
              notice: '',
              work: async () => true,
              connect: () => {},
            },
          },
          React.createElement(NewConnection, {
            initialProvider: 'openai',
            initialModel: '',
          }),
        ),
      )
    })

    const keyInput = container.querySelector('input[name="key"]') as HTMLInputElement
    const modelInput = container.querySelector('input[name="model"]') as HTMLInputElement
    await React.act(async () => { setInputValue(keyInput, 'sk-cleared-on-invalid') })

    // Start model discovery while required model field is empty.
    const fetchBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Fetch models')!
    await React.act(async () => { fetchBtn.click() })

    // Trigger form validation invalid event while discovery is still in flight -> calls clear().
    await React.act(async () => {
      modelInput.dispatchEvent(new win.Event('invalid', { bubbles: false }))
    })
    assert.equal(keyInput.value, '')

    // In-flight discovery resolves late -> MUST be discarded and never populate models from the cleared key.
    await React.act(async () => {
      resolveListModels([{ id: 'secret-key-model' }])
      await listModelsPromise
      await Promise.resolve()
    })
    assert.equal(container.querySelector('select[name="model"]'), null)
    const currentModelInput = container.querySelector('input[name="model"]') as HTMLInputElement | null
    assert.ok(currentModelInput)
    assert.equal(currentModelInput.value, '')
  } finally {
    await React.act(async () => {
      root.unmount()
    })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      HTMLInputElement: savedGlobals.HTMLInputElement,
      HTMLSelectElement: savedGlobals.HTMLSelectElement,
      FormData: savedGlobals.FormData,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Connections: pasted API key with surrounding whitespace is trimmed consistently for both Fetch models and Save (Round 7 LOW #11)', async () => {
  assert.equal(resolveEndpointApiKey('openai', undefined, '', '  sk-pasted-key  '), 'sk-pasted-key')
  assert.equal(resolveEndpointApiKey('openai-compatible', 'http://localhost:11434/v1', 'http://localhost:11434/v1', 'sk-local \n'), 'sk-local')

  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis & { __TAURI_INTERNALS__?: Record<string, unknown> }
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    FormData: globalThis.FormData,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  const submittedKeys: Array<{ method: string; apiKey: unknown }> = []
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string; params?: Record<string, unknown> } = {}) => {
      if (cmd !== 'api') return null
      if (args.method === 'keyring') return 'missing'
      if (args.method === 'listModels') {
        submittedKeys.push({ method: 'listModels', apiKey: args.params?.apiKey })
        return [{ id: 'gpt-4o' }]
      }
      if (args.method === 'addConnection') {
        submittedKeys.push({ method: 'addConnection', apiKey: args.params?.apiKey })
        return {
          id: 'conn-saved',
          provider: 'openai',
          model: 'gpt-4o',
          baseUrl: 'https://api.openai.com/v1',
          credential: 'session',
          contextTokens: 32000,
          maxTokens: 4096,
        }
      }
      if (args.method === 'assign') return true
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    FormData: win.FormData,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')
    descriptor?.set?.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
    el.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              busy: '',
              error: '',
              notice: '',
              work: async (_label: string, op: () => Promise<string | void>) => { await op(); return true },
              connect: () => {},
            },
          },
          React.createElement(NewConnection, {
            initialProvider: 'openai',
            initialModel: 'gpt-4o',
          }),
        ),
      )
    })

    const keyInput = container.querySelector('input[name="key"]') as HTMLInputElement
    await React.act(async () => { setInputValue(keyInput, '  sk-trailing-space  ') })

    const fetchBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Fetch models')!
    await React.act(async () => {
      fetchBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    const form = container.querySelector('form')!
    await React.act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    assert.deepEqual(submittedKeys, [
      { method: 'listModels', apiKey: 'sk-trailing-space' },
      { method: 'addConnection', apiKey: 'sk-trailing-space' },
    ])
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      HTMLInputElement: savedGlobals.HTMLInputElement,
      HTMLSelectElement: savedGlobals.HTMLSelectElement,
      FormData: savedGlobals.FormData,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})

test('Connections: typing initial Base URL preserves manually entered Model ID while changing Base URL after discovery still clears discovered model and API key (Round 20 #14)', async () => {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: Window & Record<string, unknown> } }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://tauri.localhost/' })
  const win = dom.window as unknown as Window & typeof globalThis & { __TAURI_INTERNALS__?: Record<string, unknown> }
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    FormData: globalThis.FormData,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }

  const savedConnections: Array<Record<string, unknown>> = []
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { method?: string; params?: Record<string, unknown> } = {}) => {
      if (cmd !== 'api') return null
      if (args.method === 'keyring') return 'missing'
      if (args.method === 'listModels') return [{ id: 'discovered-from-a' }]
      if (args.method === 'addConnection') {
        savedConnections.push(args.params ?? {})
        return {
          id: 'conn-local',
          provider: 'openai-compatible',
          model: String(args.params?.model ?? ''),
          baseUrl: String(args.params?.baseUrl ?? ''),
          credential: 'session',
          contextTokens: 32000,
          maxTokens: 4096,
        }
      }
      if (args.method === 'assign') return true
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    FormData: win.FormData,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  const { createRoot } = await import('react-dom/client')
  const container = win.document.getElementById('root')!
  const root = createRoot(container)
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')
    descriptor?.set?.call(el, value)
    el.dispatchEvent(new win.Event('input', { bubbles: true }))
    el.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              busy: '',
              error: '',
              notice: '',
              work: async (_label: string, op: () => Promise<string | void>) => { await op(); return true },
              connect: () => {},
            },
          },
          React.createElement(NewConnection, {
            initialProvider: 'openai-compatible',
          }),
        ),
      )
    })

    // 1. Fill fields in display order: Model ID FIRST, then Base URL, then API key -> Model ID MUST survive!
    const modelInput = () => container.querySelector('input[name="model"]') as HTMLInputElement
    const urlInput = () => container.querySelector('input[name="url"]') as HTMLInputElement
    const keyInput = () => container.querySelector('input[name="key"]') as HTMLInputElement

    await React.act(async () => { setInputValue(modelInput(), 'my-local-llama') })
    assert.equal(modelInput().value, 'my-local-llama')

    await React.act(async () => { setInputValue(urlInput(), 'h') })
    assert.equal(modelInput().value, 'my-local-llama', 'First Base URL keystroke MUST NOT wipe manually entered Model ID')
    await React.act(async () => { setInputValue(urlInput(), 'http://localhost:11434/v1') })
    assert.equal(modelInput().value, 'my-local-llama')

    await React.act(async () => { setInputValue(keyInput(), 'sk-local-key') })

    const form = container.querySelector('form')!
    await React.act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(savedConnections.length, 1)
    assert.equal(savedConnections[0]!.model, 'my-local-llama')
    assert.equal(savedConnections[0]!.baseUrl, 'http://localhost:11434/v1')
    assert.equal(savedConnections[0]!.apiKey, 'sk-local-key')

    // 2. Contrast: discover models on endpoint A, enter API key A, then change Base URL to B ->
    //    BOTH API key A AND discovered model from A MUST be cleared!
    await React.act(async () => { setInputValue(urlInput(), 'https://endpoint-a.example/v1') })
    await React.act(async () => { setInputValue(keyInput(), 'sk-endpoint-a') })
    const fetchBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Fetch models')!
    await React.act(async () => {
      fetchBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const modelSelect = container.querySelector('select[name="model"]') as HTMLSelectElement | null
    assert.ok(modelSelect, 'Model dropdown should appear after discovery')
    assert.equal(modelSelect!.value, 'discovered-from-a')

    await React.act(async () => { setInputValue(urlInput(), 'https://endpoint-b.example/v1') })
    assert.equal(keyInput().value, '', 'API key MUST clear when Base URL changes from A to B')
    assert.equal(container.querySelector('select[name="model"]'), null, 'Discovered model list MUST clear on Base URL change')
    assert.equal(modelInput().value, '', 'Discovered model from endpoint A MUST clear on Base URL change to B')
  } finally {
    await React.act(async () => { root.unmount() })
    ;(dom.window as unknown as { close?: () => void }).close?.()
    Object.assign(globalThis, {
      window: savedGlobals.window,
      document: savedGlobals.document,
      HTMLElement: savedGlobals.HTMLElement,
      HTMLInputElement: savedGlobals.HTMLInputElement,
      HTMLSelectElement: savedGlobals.HTMLSelectElement,
      FormData: savedGlobals.FormData,
      Node: savedGlobals.Node,
      Event: savedGlobals.Event,
      CustomEvent: savedGlobals.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: savedGlobals.IS_REACT_ACT_ENVIRONMENT,
    })
    if (savedGlobals.navigator) {
      Object.defineProperty(globalThis, 'navigator', savedGlobals.navigator)
    }
  }
})
