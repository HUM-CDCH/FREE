import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { act } from 'react'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import type { ModelConfig, ModelConnection, ProbeResult, ProviderDescriptor, Route } from '../../studio/shared/modelConfig.contract'
import { DESKTOP_HTTP_FORBIDDEN_ERROR } from '../../studio/src/durableApi'
import {
  assertDefaultProviderConfigApiAllowed,
  setDefaultProviderConfigApiForbidden,
} from '../../studio/src/providerConfigGuard'
import { ProviderConfigApiProvider } from '../../studio/src/ProviderConfigApiProvider'
import ModalDialog from '../../studio/src/ui/ModalDialog'
import { getModelConfig, probeModelConnection, putModelConfig } from '../../studio/src/providerConfig/providerConfig.data'
import { modelKeyFor } from '../../studio/src/modelKeys/modelKeyStore'
import type { Target } from '../src/connections.ts'
import type { DesktopJobSummary, DesktopWorkspaceState } from '../ui/session.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const {
  ClaudeCodeRuntimePanel,
  computeProviderDestinationDiff,
  createDesktopProviderConfigApi,
  desktopArticleIssue,
  desktopBaseUrlIssue,
  formatDesktopExtractionModelKey,
  isLoopbackHttpUrl,
  normalizeDesktopBaseUrl,
  shouldAutoProbeDesktopConnection,
} = await import('../ui/desktopProviderConfigApi.ts')
const {
  default: Connections,
  CodexProviderRuntimePanel,
  NewConnection,
  RoleAssignmentsSection,
  SavedConnectionsSection,
  hasSeparateReasoningRoute,
  saveAndAssignConnection,
} = await import('../ui/Connections.tsx')
const { createDesktopBatchApi } = await import('../ui/desktopBatchApi.ts')
const {
  buildDesktopExtractionModelListing,
  createDesktopDurableApi,
  encodeDesktopTargetDescriptorKey,
  encodeDesktopTargetKey,
  resolveDesktopTarget,
} = await import('../ui/desktopDurableApi.ts')
const { createDesktopProjectApi } = await import('../ui/desktopProjectApi.ts')
const {
  BatchConsentDialog,
  Consent,
  ProviderApplyConsentDialog,
  buildBatchConsentSummary,
  buildResumeConsentParams,
  buildResumeConsentSend,
  executeBatchResume,
  isTargetRecoverable,
  jobTargetsMatchLive,
  needsResumeConsent,
  resolveAdmitTargets,
} = await import('../ui/App.tsx')
const {
  Session,
  assignedTarget,
  blockedReasoningDestinationReason,
  destination,
  effectiveRoleTarget,
  extractDestinations,
  sameTarget,
} = await import('../ui/session.ts')

const CONN_OPENAI = '11111111-1111-4111-8111-111111111101'
const CONN_ANTHROPIC = '11111111-1111-4111-8111-111111111102'
const CONN_OLLAMA = '11111111-1111-4111-8111-111111111103'
const CONN_CLAUDE = '11111111-1111-4111-8111-111111111104'
const CONN_CODEX = '11111111-1111-4111-8111-111111111105'
const PROJECT_ID = '22222222-2222-4222-8222-222222222201'
const DOC_1 = '33333333-3333-4333-8333-333333333301'
const SRC_REV_1 = '44444444-4444-4444-8444-444444444401'
const SCHEMA_ID = '55555555-5555-4555-8555-555555555501'
const REV_1 = '66666666-6666-4666-8666-666666666601'
const BATCH_1 = '77777777-7777-4777-8777-777777777701'
const JOB_1 = '88888888-8888-4888-8888-888888888801'

const ALL_EIGHT_PROVIDERS: ProviderDescriptor[] = [
  { kind: 'ollama', label: 'Ollama', transport: 'http', authentication: 'none', defaultBaseUrl: 'http://127.0.0.1:11434' },
  { kind: 'openai', label: 'OpenAI', transport: 'http', authentication: 'managed', defaultBaseUrl: 'https://api.openai.com/v1' },
  { kind: 'anthropic', label: 'Anthropic', transport: 'http', authentication: 'managed', defaultBaseUrl: 'https://api.anthropic.com/v1' },
  { kind: 'google', label: 'Google', transport: 'http', authentication: 'managed', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  { kind: 'codex-cli', label: 'Codex CLI', transport: 'cli', authentication: 'none', defaultBaseUrl: null },
  { kind: 'claude-code', label: 'Claude Code', transport: 'cli', authentication: 'none', defaultBaseUrl: null },
  { kind: 'openai-compatible', label: 'OpenAI-compatible', transport: 'http', authentication: 'optional', defaultBaseUrl: null },
  { kind: 'vllm', label: 'vLLM', transport: 'http', authentication: 'optional', defaultBaseUrl: 'http://127.0.0.1:8000/v1' },
]

const TARGET_FIELDS: Target = {
  id: CONN_OPENAI,
  provider: 'openai',
  model: 'gpt-5-mini',
  baseUrl: 'https://api.openai.com/v1',
  credential: 'session',
  contextTokens: 128000,
  maxTokens: 16000,
}

const TARGET_REASONING: Target = {
  id: CONN_ANTHROPIC,
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  baseUrl: 'https://api.anthropic.com/v1',
  credential: 'remembered',
  contextTokens: 200000,
  maxTokens: 16000,
}

const TARGET_ALT: Target = {
  id: CONN_OLLAMA,
  provider: 'ollama',
  model: 'qwen3:8b',
  baseUrl: 'http://127.0.0.1:11434',
  credential: 'none',
  contextTokens: 32000,
  maxTokens: 4096,
}

async function setupJsdom() {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as {
    JSDOM: new (html: string, opts?: { url?: string; pretendToBeVisual?: boolean }) => {
      window: Window & Record<string, unknown>
    }
  }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://tauri.localhost/',
    pretendToBeVisual: true,
  })
  const win = dom.window
  const dialogProto = (
    win.HTMLDialogElement as unknown as { prototype?: { showModal?: () => void; close?: () => void } } | undefined
  )?.prototype
  if (dialogProto) {
    dialogProto.showModal ??= function (this: HTMLElement) { this.setAttribute('open', '') }
    dialogProto.close ??= function (this: HTMLElement) { this.removeAttribute('open') }
  }
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    Node: globalThis.Node,
    Element: globalThis.Element,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    CustomEvent: globalThis.CustomEvent,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    FormData: globalThis.FormData,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: globalThis.fetch,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Node: win.Node,
    Element: win.Element,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    CustomEvent: win.CustomEvent,
    AbortController: win.AbortController,
    AbortSignal: win.AbortSignal,
    FormData: win.FormData,
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })
  const { createRoot } = await import('react-dom/client')

  return {
    win,
    createRoot,
    container: win.document.getElementById('root')!,
    trapFetchAndStorage() {
      globalThis.fetch = (() => {
        throw new Error('Unexpected fetch() in Desktop ProviderConfig test')
      }) as typeof fetch
      const throwingStorage = new Proxy({} as Storage, {
        get() {
          throw new Error('Unexpected localStorage access in Desktop ProviderConfig test')
        },
      })
      Object.defineProperty(globalThis, 'localStorage', { value: throwingStorage, configurable: true })
      Object.defineProperty(win, 'localStorage', { value: throwingStorage, configurable: true })
    },
    cleanup() {
      ;(dom.window as unknown as { close?: () => void }).close?.()
      Object.assign(globalThis, {
        window: saved.window,
        document: saved.document,
        HTMLElement: saved.HTMLElement,
        HTMLInputElement: saved.HTMLInputElement,
        HTMLSelectElement: saved.HTMLSelectElement,
        Node: saved.Node,
        Element: saved.Element,
        Event: saved.Event,
        KeyboardEvent: saved.KeyboardEvent,
        CustomEvent: saved.CustomEvent,
        AbortController: saved.AbortController,
        AbortSignal: saved.AbortSignal,
        FormData: saved.FormData,
        getComputedStyle: saved.getComputedStyle,
        fetch: saved.fetch,
        IS_REACT_ACT_ENVIRONMENT: saved.IS_REACT_ACT_ENVIRONMENT,
      })
      if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
      if (saved.localStorage) Object.defineProperty(globalThis, 'localStorage', saved.localStorage)
    },
  }
}

async function flushTicks(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const proto = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')
  proto?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function makeBaseLoadPayload() {
  const config: ModelConfig = {
    connections: [
      { id: CONN_OPENAI, name: 'OpenAI Primary', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      { id: CONN_ANTHROPIC, name: 'Anthropic Reasoning', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', hasKey: true },
      { id: CONN_OLLAMA, name: 'Local Ollama', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      { id: CONN_CLAUDE, name: 'Claude CLI', provider: 'claude-code', baseUrl: null, hasKey: false },
      { id: CONN_CODEX, name: 'Codex Local', provider: 'codex-cli', baseUrl: null, hasKey: false },
    ],
    routes: {
      interaction: { connectionId: CONN_OPENAI, modelId: 'gpt-5-mini' },
      schemaSuggestion: { connectionId: CONN_OLLAMA, modelId: 'qwen3:8b' },
    },
    extractionModels: {
      fields: `${CONN_OPENAI}:gpt-5-mini`,
      reasoning: `${CONN_ANTHROPIC}:claude-sonnet-4-5`,
    },
    ingestionModels: {
      ocr: 'surya',
      layout: 'heron_101',
    },
    extractionSettings: {
      article: { ...REFERENCE_ARTICLE, grounding_overflow: 'windows' },
      catalog: { unified: {} },
    },
  }
  return {
    config,
    configRevision: 0,
    providers: ALL_EIGHT_PROVIDERS,
    deployment: { connections: [], defaultRoute: null },
    extractionListing: {
      defaults: {
        fields: `${CONN_OPENAI}:gpt-5-mini`,
        reasoning: `${CONN_ANTHROPIC}:claude-sonnet-4-5`,
      },
      models: [
        { key: `${CONN_OPENAI}:gpt-5-mini`, repo: 'OpenAI Primary · gpt-5-mini', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        { key: `${CONN_ANTHROPIC}:claude-sonnet-4-5`, repo: 'Anthropic Reasoning · claude-sonnet-4-5', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
      ],
    },
    ingestionListing: {
      defaults: { ocr: 'surya', layout: 'heron_101' },
      models: {
        ocr: [
          { key: 'surya', label: 'Surya 2', serving: true },
          { key: 'granite_docling_v2_2b', label: 'Granite Docling v2 2B', serving: true },
        ],
        layout: [
          { key: 'heron_101', label: 'Heron-101', serving: true },
        ],
      },
    },
    keyStates: {
      [CONN_OPENAI]: { hasKey: true, credential: 'session' as const, provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1' },
      [CONN_ANTHROPIC]: { hasKey: true, credential: 'remembered' as const, provider: 'anthropic' as const, baseUrl: 'https://api.anthropic.com/v1' },
    },
    ocrModel: 'surya' as const,
    codexRuntime: {
      supported: true,
      state: 'ready' as const,
      installedVersion: '0.1.0',
      requiredVersion: '0.1.0',
      inUse: false,
      partialBytes: 0,
      offer: null,
      operation: null,
      errorCode: null,
    },
    claudeCodeStatus: { state: 'unauthenticated' as const },
    extractionRoutes: {
      fields: { connectionId: CONN_OPENAI, modelId: 'gpt-5-mini' } as Route,
      reasoning: { connectionId: CONN_ANTHROPIC, modelId: 'claude-sonnet-4-5' } as Route,
    },
  }
}

function makeWorkspace(overrides: Partial<DesktopWorkspaceState> = {}): DesktopWorkspaceState {
  return {
    projectId: PROJECT_ID,
    active: false,
    projects: [{ id: PROJECT_ID, name: 'Archival Study', sourceDocumentCount: 1 }],
    projectSources: [{ id: SRC_REV_1, documentId: DOC_1, name: 'folio-01.pdf', pageCount: 3 }],
    sources: [{ id: SRC_REV_1, documentId: DOC_1, name: 'folio-01.pdf', pageCount: 3, incompletePages: [] }],
    schemas: [
      {
        id: REV_1,
        extractionSchemaId: SCHEMA_ID,
        revisionNumber: 1,
        definition: { recordDescription: 'Archival ledger', recordScope: 'records', schemaNodes: [] },
      },
    ],
    extractionSchemas: [
      {
        id: SCHEMA_ID,
        projectContextId: PROJECT_ID,
        name: 'Ledger Template',
        createdAt: '2026-12-15T10:00:00.000Z',
        latestRevisionId: REV_1,
        latestRevisionNumber: 1,
        latestOrigin: 'researcher-edit',
        latestSummary: null,
        latestCreatedAt: '2026-12-15T10:00:00.000Z',
        latestStabilisedAt: '2026-12-15T10:05:00.000Z',
        latestFieldCount: 1,
        hasStabilisedRevision: true,
        extractionCount: 1,
      },
    ],
    jobs: [],
    connections: [TARGET_FIELDS, TARGET_REASONING],
    connectionRecords: [
      { id: CONN_OPENAI, name: 'OpenAI Primary', provider: 'openai', baseUrl: 'https://api.openai.com/v1', credential: 'session', state: 'active' },
      { id: CONN_ANTHROPIC, name: 'Anthropic Reasoning', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', credential: 'remembered', state: 'active' },
    ],
    roles: {
      extract: TARGET_FIELDS,
      fields: TARGET_FIELDS,
      reasoning: TARGET_REASONING,
      chat: TARGET_FIELDS,
      schema: TARGET_FIELDS,
    },
    extractionSettings: {
      article: { ...REFERENCE_ARTICLE, grounding_overflow: 'skip' },
      catalog: { unified: {} },
    },
    sessionMissing: [],
    preparation: null,
    cuda: false,
    modelInventory: [],
    preferences: { ocrModel: 'surya', wizardNeeded: false },
    codexRuntime: null,
    ...overrides,
  } as unknown as DesktopWorkspaceState
}

test('main.tsx seals all 4 Studio default HTTP guards and ProviderConfigApi fails closed without injection', async () => {
  const mainSource = readFileSync(new URL('../ui/main.tsx', import.meta.url), 'utf8')
  assert.match(mainSource, /setDefaultDurableApiForbidden\(true\)/)
  assert.match(mainSource, /setDefaultBatchApiForbidden\(true\)/)
  assert.match(mainSource, /setDefaultProjectApiForbidden\(true\)/)
  assert.match(mainSource, /setDefaultProviderConfigApiForbidden\(true\)/)

  setDefaultProviderConfigApiForbidden(true)
  try {
    assert.throws(() => assertDefaultProviderConfigApiAllowed(), new RegExp(DESKTOP_HTTP_FORBIDDEN_ERROR))
    await assert.rejects(() => getModelConfig(), new RegExp(DESKTOP_HTTP_FORBIDDEN_ERROR))
    await assert.rejects(
      () => probeModelConnection({ id: CONN_OPENAI, name: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: false }),
      new RegExp(DESKTOP_HTTP_FORBIDDEN_ERROR),
    )
    await assert.rejects(
      () =>
        putModelConfig({
          connections: [],
          routes: { schemaSuggestion: null, interaction: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        }),
      new RegExp(DESKTOP_HTTP_FORBIDDEN_ERROR),
    )
    assert.throws(
      () => modelKeyFor('desktop', { id: CONN_OPENAI, provider: 'openai', baseUrl: 'https://api.openai.com/v1' }),
      new RegExp(DESKTOP_HTTP_FORBIDDEN_ERROR),
    )
  } finally {
    setDefaultProviderConfigApiForbidden(false)
  }
})

test('desktopProviderConfigApi helpers enforce official hosts, source_spans Article gate, loopback probing, and destination diff', () => {
  // Base URL validation matches Desktop security policy.
  assert.equal(desktopBaseUrlIssue('openai', 'https://api.openai.com/v1'), null)
  assert.match(desktopBaseUrlIssue('openai', 'https://evil-proxy.example/v1') ?? '', /official API endpoint/i)
  assert.match(desktopBaseUrlIssue('anthropic', 'https://evil-proxy.example/v1') ?? '', /official API endpoint/i)
  assert.match(desktopBaseUrlIssue('google', 'https://evil-proxy.example/v1') ?? '', /official API endpoint/i)
  assert.equal(desktopBaseUrlIssue('ollama', ''), null)
  assert.equal(desktopBaseUrlIssue('codex-cli', ''), null)
  assert.equal(desktopBaseUrlIssue('claude-code', ''), null)
  assert.match(desktopBaseUrlIssue('openai-compatible', 'https://auth.openai.com/v1') ?? '', /Auth URLs/i)

  // Active options and both historical reader shapes must still open in Advanced.
  const { row_blocks, ...beforeRowBlocks } = REFERENCE_ARTICLE
  const { batches_version, ...legacy } = beforeRowBlocks
  assert.equal(row_blocks, 'auto')
  assert.equal(batches_version, 2)
  assert.equal(desktopArticleIssue({ article: beforeRowBlocks }), null)
  assert.equal(desktopArticleIssue({ article: legacy }), null)
  assert.match(desktopArticleIssue({ article: { ...legacy, row_blocks } }) ?? '', /source-spans/i)
  assert.equal(desktopArticleIssue({ article: { ...REFERENCE_ARTICLE, grounding_overflow: 'windows' } }), null)
  assert.equal(desktopArticleIssue({ article: { ...REFERENCE_ARTICLE, grounding_overflow: 'skip' } }), null)
  assert.match(desktopArticleIssue({ article: { ...REFERENCE_ARTICLE, reading: 'source_batch' } }) ?? '', /source-spans/i)
  assert.match(desktopArticleIssue({ article: { ...REFERENCE_ARTICLE, context: 'bounded' } }) ?? '', /source-spans/i)

  // Loopback & auto-probe gating: CLI + loopback + saved unchanged endpoints auto-probe; new/changed remote hosts do not.
  assert.equal(isLoopbackHttpUrl('http://127.0.0.1:11434'), true)
  assert.equal(isLoopbackHttpUrl('http://localhost:8000/v1'), true)
  assert.equal(isLoopbackHttpUrl('https://api.openai.com/v1'), false)
  const savedMap = new Map([
    [CONN_OPENAI, { provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1' }],
  ])
  assert.equal(
    shouldAutoProbeDesktopConnection({ id: CONN_OLLAMA, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' }, savedMap),
    true,
  )
  assert.equal(
    shouldAutoProbeDesktopConnection({ id: CONN_OPENAI, provider: 'openai', baseUrl: 'https://api.openai.com/v1' }, savedMap),
    true,
  )
  assert.equal(
    shouldAutoProbeDesktopConnection({ id: '99999999-9999-4999-8999-999999999999', provider: 'openai-compatible', baseUrl: 'https://remote.example/v1' }, savedMap),
    false,
  )

  // Destination diff: ignores renames & loopback Ollama; flags new/changed remote hosts and updated remote credentials.
  const prev = makeBaseLoadPayload().config
  const renamed = {
    ...prev,
    connections: prev.connections.map(c => (c.id === CONN_OPENAI ? { ...c, name: 'OpenAI Renamed' } : c)),
  }
  assert.deepEqual(computeProviderDestinationDiff(prev, renamed, []), [])
  const withNewLoopback: ModelConfig = {
    ...prev,
    connections: [...prev.connections, { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Local vLLM', provider: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1', hasKey: false }],
  }
  assert.deepEqual(computeProviderDestinationDiff(prev, withNewLoopback, []), [])
  const withNewRemote: ModelConfig = {
    ...prev,
    connections: [...prev.connections, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'EU Gateway', provider: 'openai-compatible', baseUrl: 'https://eu.example/v1', hasKey: true }],
  }
  const diff = computeProviderDestinationDiff(prev, withNewRemote, [{ connectionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', key: 'sk-test-1234', remember: false }])
  assert.equal(diff.length, 1)
  assert.equal(diff[0]!.reason, 'new_destination')
  assert.equal(diff[0]!.baseUrl, 'https://eu.example/v1')

  // Friendly formatting for opaque Desktop extraction model keys.
  assert.equal(
    formatDesktopExtractionModelKey(`${CONN_OPENAI}:gpt-5-mini`, null, prev.connections),
    'OpenAI Primary · gpt-5-mini',
  )
})

test('Desktop <Connections /> mounts Studio ProviderConfigPage over IPC with zero fetch/localStorage, all 8 providers, manual remote probe, session-only key default, CLI runtimes, dual routes, and Advanced gate', async () => {
  const dom = await setupJsdom()
  dom.trapFetchAndStorage()
  setDefaultProviderConfigApiForbidden(true)

  const ipcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  let payload = makeBaseLoadPayload()
  const probeRequests: Array<{ connection: ModelConnection; typedKey?: string; useStoredKey?: boolean }> = []
  let applyPayload: Record<string, unknown> | null = null
  let consentCalls = 0
  let allowConsent = true

  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    const rec = params as Record<string, unknown>
    ipcCalls.push({ method, params: rec })
    if (method === 'providerConfigLoad') return payload as unknown as T
    if (method === 'providerConfigProbe') {
      const req = rec as { connection: ModelConnection; typedKey?: string; useStoredKey?: boolean }
      probeRequests.push(req)
      const conn = req.connection
      const modelsByProvider: Record<string, string[]> = {
        openai: ['gpt-5-mini', 'gpt-5'],
        anthropic: ['claude-sonnet-4-5', 'claude-opus-4-1'],
        ollama: ['qwen3:8b'],
        'claude-code': ['claude-sonnet-4-5'],
        'codex-cli': ['gpt-5-codex'],
        'openai-compatible': ['custom-model-1'],
      }
      const res: ProbeResult = {
        checkedAt: '2026-12-18T09:00:00.000Z',
        status: 'connected',
        message: 'Reachable',
        catalog: (modelsByProvider[conn.provider] ?? ['test-model']).map(id => ({ id, label: id })),
      }
      return res as unknown as T
    }
    if (method === 'providerConfigApply') {
      applyPayload = rec
      assert.equal(typeof rec.expectedConfigRevision, 'number', 'providerConfigApply must include expectedConfigRevision (P4R5-6)')
      const committed = rec.config as ModelConfig
      const nextRev = (rec.expectedConfigRevision as number) + 1
      payload = { ...payload, config: committed, configRevision: nextRev }
      return { config: committed, configRevision: nextRev } as unknown as T
    }
    if (method === 'claudeAuthStatus') {
      return { state: 'authenticated' } as unknown as T
    }
    if (method === 'codexAuthStatus') {
      return { state: 'authenticated' } as unknown as T
    }
    throw new Error(`Unexpected IPC: ${method}`)
  }

  const providerConfigApi = createDesktopProviderConfigApi(invoke, {
    confirmDestinationChanges: async () => {
      consentCalls += 1
      return allowConsent
    },
    renderCodexRuntime: (_conn, initialRuntime) =>
      React.createElement(CodexProviderRuntimePanel, { initialRuntime, invoke }),
  })

  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ProviderConfigApiProvider,
          { api: providerConfigApi },
          React.createElement(Connections, { onClose: () => {} }),
        ),
      )
    })
    await flushTicks(8)

    // Models tab renders Step 1 OCR, Step 2 Assistant/Template, and Step 3 dual Field values + Reasoning pickers.
    assert.match(dom.container.textContent ?? '', /Model Configuration/)
    assert.match(dom.container.textContent ?? '', /Reading documents/)
    assert.match(dom.container.textContent ?? '', /Field values/)
    assert.match(dom.container.textContent ?? '', /Reasoning/)
    assert.ok(probeRequests.some(r => r.connection.id === CONN_OPENAI && r.useStoredKey === true))
    assert.ok(probeRequests.some(r => r.connection.id === CONN_OLLAMA && !r.useStoredKey && !r.typedKey))

    // Switch to Connections tab and verify all 8 providers in Add connection menu.
    const connectionsTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('Connections')) as HTMLButtonElement
    assert.ok(connectionsTab)
    await act(async () => { connectionsTab.click() })
    await flushTicks(4)

    const addBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Add connection')) as HTMLButtonElement
    assert.ok(addBtn)
    await act(async () => { addBtn.click() })
    await flushTicks(2)
    const menuButtons = [...dom.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    const menuItems = menuButtons.map(el => el.querySelector('b')?.textContent?.trim() ?? el.textContent?.trim())
    for (const expected of ['Ollama', 'OpenAI', 'Anthropic', 'Google', 'Codex CLI', 'Claude Code', 'OpenAI-compatible', 'vLLM']) {
      assert.ok(menuItems.includes(expected), `Expected ${expected} in Add connection menu, got ${menuItems.join(', ')}`)
    }
    assert.match(menuButtons.find(el => el.querySelector('b')?.textContent?.trim() === 'Codex CLI')?.textContent ?? '', /Local CLI login/)
    assert.match(menuButtons.find(el => el.querySelector('b')?.textContent?.trim() === 'Claude Code')?.textContent ?? '', /Local CLI login/)

    // Add a new OpenAI-compatible remote connection: MUST NOT auto-probe until Check connection is clicked!
    const probeCountBeforeAdd = probeRequests.length
    const compatMenuItem = menuButtons.find(el => el.querySelector('b')?.textContent?.trim() === 'OpenAI-compatible') as HTMLButtonElement
    await act(async () => { compatMenuItem.click() })
    await flushTicks(4)

    const baseUrlInput = [...dom.container.querySelectorAll('input')].find(i => i.previousElementSibling?.textContent === 'Base URL' || i.closest('label')?.textContent?.includes('Base URL')) as HTMLInputElement
    assert.ok(baseUrlInput, 'Expected Base URL input on OpenAI-compatible connection')
    await act(async () => { setInputValue(baseUrlInput, 'https://new-remote.example/v1') })
    await flushTicks(4)
    assert.equal(probeRequests.length, probeCountBeforeAdd, 'New remote HTTP host must NOT auto-probe before Check connection')

    // Typing an API key keeps "Remember key in OS keychain" unchecked by default (session-only).
    const keyInput = [...dom.container.querySelectorAll('input')].find(i => i.getAttribute('placeholder')?.includes('key') || i.getAttribute('placeholder')?.includes('Paste')) as HTMLInputElement
    assert.ok(keyInput, 'Expected API key input')
    await act(async () => { setInputValue(keyInput, 'sk-remote-session-only') })
    await flushTicks(4)
    const rememberCheckbox = dom.container.querySelector('input[type="checkbox"]') as HTMLInputElement
    assert.ok(rememberCheckbox, 'Expected OS keychain opt-in checkbox')
    assert.equal(rememberCheckbox.checked, false, 'API key must default to session-only (unchecked keychain opt-in)')
    assert.equal(probeRequests.length, probeCountBeforeAdd, 'Typing a key on a new remote host must still NOT auto-probe')

    // Clicking explicit Check connection probes with typedKey.
    const checkBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Check connection') as HTMLButtonElement
    assert.ok(checkBtn && !checkBtn.disabled, 'Check connection button should be enabled')
    await act(async () => { checkBtn.click() })
    await flushTicks(4)
    assert.equal(probeRequests.length, probeCountBeforeAdd + 1)
    assert.equal(probeRequests.at(-1)?.typedKey, 'sk-remote-session-only')
    assert.equal(probeRequests.at(-1)?.connection.baseUrl, 'https://new-remote.example/v1')

    // Selecting Claude Code connection renders ClaudeCodeRuntimePanel and Refresh status calls claudeAuthStatus.
    const claudeConnBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Claude CLI')) as HTMLButtonElement
    assert.ok(claudeConnBtn)
    await act(async () => { claudeConnBtn.click() })
    await flushTicks(4)
    const claudePanel = dom.container.querySelector('[data-testid="desktop-claude-code-runtime"]')
    assert.ok(claudePanel, 'Expected ClaudeCodeRuntimePanel to render for claude-code connection')
    assert.match(claudePanel.textContent ?? '', /Not signed in/)
    const refreshClaudeBtn = [...claudePanel.querySelectorAll('button')].find(b => b.textContent?.includes('Refresh status')) as HTMLButtonElement
    await act(async () => { refreshClaudeBtn.click() })
    await flushTicks(4)
    assert.match(claudePanel.textContent ?? '', /Signed in/)

    // Selecting Codex CLI connection renders CodexProviderRuntimePanel.
    const codexConnBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Codex Local')) as HTMLButtonElement
    assert.ok(codexConnBtn)
    await act(async () => { codexConnBtn.click() })
    await flushTicks(4)
    assert.ok(dom.container.querySelector('[data-testid="desktop-codex-runtime"]'), 'Expected CodexProviderRuntimePanel to render')

    // Apply with consent rejected does NOT invoke providerConfigApply; accepting consent applies with remember: false & extractionRoutes.
    allowConsent = false
    const applyBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
    assert.ok(applyBtn && !applyBtn.disabled)
    await act(async () => { applyBtn.click() })
    await flushTicks(4)
    assert.equal(consentCalls, 1)
    assert.equal(applyPayload, null, 'Declined remote destination consent must block providerConfigApply')

    allowConsent = true
    await act(async () => { applyBtn.click() })
    await flushTicks(4)
    assert.equal(consentCalls, 2)
    assert.ok(applyPayload, 'Approved consent should invoke providerConfigApply')
    const appliedKeys = (applyPayload as { keys: Array<{ key: string; remember?: boolean }> }).keys
    assert.equal(appliedKeys.length, 1)
    assert.equal(appliedKeys[0]!.key, 'sk-remote-session-only')
    assert.equal(appliedKeys[0]!.remember, false, 'Default unchecked keychain checkbox must send remember: false')
    const appliedRoutes = (applyPayload as { extractionRoutes?: { fields?: Route | null; reasoning?: Route | null } }).extractionRoutes
    assert.equal(appliedRoutes?.fields?.connectionId, CONN_OPENAI)
    assert.equal(appliedRoutes?.reasoning?.connectionId, CONN_ANTHROPIC)

    // Advanced tab & How this works guide reflect Desktop's source_spans Article capability gate.
    const advancedTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('Advanced')) as HTMLButtonElement
    assert.ok(advancedTab)
    await act(async () => { advancedTab.click() })
    await flushTicks(4)
    const helpBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('How this works')) as HTMLButtonElement
    assert.ok(helpBtn, 'Expected How this works button in Advanced tab')
    await act(async () => { helpBtn.click() })
    await flushTicks(4)
    const guideText = dom.container.textContent ?? ''
    assert.match(guideText, /Desktop supports the source-spans reader only/i)
    const useSettingsBtns = [...dom.container.querySelectorAll('button')].filter(b => b.textContent?.includes('Use these settings')) as HTMLButtonElement[]
    assert.ok(useSettingsBtns.some(btn => btn.disabled), 'Unsupported Article starting points must be disabled in AdvancedGuide')
  } finally {
    await act(async () => { root.unmount() })
    setDefaultProviderConfigApiForbidden(false)
    dom.cleanup()
  }
})

test('ProviderApplyConsentDialog renders new remote destination details and resolves confirm/cancel', async () => {
  const dom = await setupJsdom()
  const results: boolean[] = []
  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: makeWorkspace(),
              work: async () => true,
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(ProviderApplyConsentDialog, {
            changes: [
              {
                connectionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                name: 'EU Gateway',
                provider: 'openai-compatible',
                baseUrl: 'https://eu.example/v1',
                reason: 'new_destination',
              },
            ],
            onResolve: confirmed => results.push(confirmed),
          }),
        ),
      )
    })
    await flushTicks(3)
    assert.match(dom.container.textContent ?? '', /Confirm remote provider destination/)
    assert.match(dom.container.textContent ?? '', /https:\/\/eu\.example\/v1/)
    assert.match(dom.container.textContent ?? '', /EU Gateway · OpenAI compatible/)

    const confirmBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Confirm and apply')) as HTMLButtonElement
    assert.ok(confirmBtn)
    await act(async () => { confirmBtn.click() })
    assert.deepEqual(results, [true])
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})

test('Dual-target (fields != reasoning) disclosure works in single-doc Consent, BatchConsentDialog, and executeBatchResume', async () => {
  const dom = await setupJsdom()
  const ws = makeWorkspace()
  const dests = extractDestinations(ws)
  assert.equal(dests.fields?.id, CONN_OPENAI)
  assert.equal(dests.reasoning?.id, CONN_ANTHROPIC)

  const pausedDualJob: DesktopJobSummary = {
    id: JOB_1,
    documentId: DOC_1,
    extractionSchemaId: SCHEMA_ID,
    schemaRevisionNumber: 1,
    schemaRecordScope: 'records',
    schemaRecordDescription: 'Archival ledger',
    schemaName: 'Ledger Template',
    state: 'paused',
    intent: 'PAUSE',
    version: 1,
    createdAt: '2026-12-16T09:00:00.000Z',
    error: null,
    unknown: 0,
    total: 2,
    saved: 1,
    reviewed: false,
    inputs: {
      mode: 'batch',
      batchId: BATCH_1,
      projectId: PROJECT_ID,
      schemaRevisionId: REV_1,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'folio-01.pdf',
      target: TARGET_FIELDS,
      reasoningTarget: TARGET_ALT,
    },
  }

  // Only reasoning changed relative to live (TARGET_ALT -> TARGET_REASONING): MUST require resume consent!
  assert.equal(jobTargetsMatchLive(pausedDualJob.inputs, TARGET_FIELDS, TARGET_REASONING), false)
  assert.equal(needsResumeConsent(pausedDualJob, TARGET_FIELDS, TARGET_REASONING), true)
  assert.equal(needsResumeConsent(pausedDualJob, TARGET_FIELDS, TARGET_ALT), false)

  // Single-doc Consent shows BOTH Field values and Reasoning destinations, and sends BOTH targets when switching.
  const resumedSinglePayloads: object[] = []
  const send = buildResumeConsentSend(pausedDualJob, ws.schemas, ws.extractionSchemas)
  assert.equal(send.reasoningTarget?.id, CONN_OLLAMA)

  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: ws,
              work: async () => true,
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(Consent, {
            send,
            close: () => {},
            callResume: async params => { resumedSinglePayloads.push(params) },
          }),
        ),
      )
    })
    await flushTicks(3)
    assert.match(dom.container.textContent ?? '', /Field values/)
    assert.match(dom.container.textContent ?? '', /OpenAI · gpt-5-mini/)
    assert.match(dom.container.textContent ?? '', /Reasoning/)
    assert.match(dom.container.textContent ?? '', /Ollama · qwen3:8b/)

    // Toggle "Switch to the current connection" -> displays live Anthropic reasoning target and submits both targets.
    const switchCb = dom.container.querySelector('input[type="checkbox"]') as HTMLInputElement
    assert.ok(switchCb)
    await act(async () => { switchCb.click() })
    await flushTicks(2)
    assert.match(dom.container.textContent ?? '', /Anthropic · claude-sonnet-4-5/)

    const resumeBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Resume extraction')) as HTMLButtonElement
    await act(async () => { resumeBtn.click() })
    await flushTicks(3)
    assert.equal(resumedSinglePayloads.length, 1)
    assert.deepEqual(resumedSinglePayloads[0], buildResumeConsentParams(JOB_1, 0, TARGET_FIELDS, TARGET_REASONING))

    // Batch open consent discloses BOTH Field values and Reasoning destinations.
    const openSummary = buildBatchConsentSummary(
      { kind: 'open', projectContextId: PROJECT_ID, schemaRevisionId: REV_1, strategy: 'CATALOG', sourceDocumentIds: [DOC_1] },
      ws,
    )
    assert.equal(openSummary.target?.id, CONN_OPENAI)
    assert.equal(openSummary.reasoningTarget?.id, CONN_ANTHROPIC)

    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: ws,
              work: async () => true,
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(BatchConsentDialog, {
            summary: openSummary,
            currentTarget: TARGET_FIELDS,
            currentReasoningTarget: TARGET_REASONING,
            onResolve: () => {},
          }),
        ),
      )
    })
    await flushTicks(3)
    assert.match(dom.container.textContent ?? '', /Field values/)
    assert.match(dom.container.textContent ?? '', /OpenAI · gpt-5-mini/)
    assert.match(dom.container.textContent ?? '', /Reasoning/)
    assert.match(dom.container.textContent ?? '', /Anthropic · claude-sonnet-4-5/)

    // Batch resume detects reasoning-only mismatch and forwards BOTH target and reasoningTarget on switch.
    const wsWithPaused = makeWorkspace({ jobs: [pausedDualJob] })
    const resumeSummary = buildBatchConsentSummary(
      {
        kind: 'resume',
        projectContextId: PROJECT_ID,
        schemaRevisionId: REV_1,
        strategy: 'CATALOG',
        sourceDocumentIds: [DOC_1],
        batch: {
          batchExtractionId: BATCH_1,
          projectContextId: PROJECT_ID,
          schemaRevisionId: REV_1,
          extractionSchemaId: SCHEMA_ID,
          extractionSchemaName: 'Ledger Template',
          schemaRevisionNumber: 1,
          strategy: 'CATALOG',
          executionStatus: 'PAUSED',
          createdAt: '2026-12-16T09:00:00.000Z',
          trial: false,
          members: [{ extractionId: JOB_1, sourceDocumentId: DOC_1, sourceRepresentationRevisionId: SRC_REV_1, executionStatus: 'PAUSED', completed: false, reviewable: false, missingCount: 0, currentReview: null }],
        },
      },
      wsWithPaused,
    )
    assert.equal(resumeSummary.mismatchedCount, 1)
    assert.equal(resumeSummary.resumableJobs[0]!.reasoningTarget?.id, CONN_OLLAMA)

    const batchResumeCalls: ReturnType<typeof buildResumeConsentParams>[] = []
    const executed = await executeBatchResume({
      workspace: wsWithPaused,
      decision: {
        batchId: BATCH_1,
        confirmedUnknown: false,
        switchToCurrentTarget: true,
        consentedJobs: resumeSummary.resumableJobs,
      },
      callResume: async params => { batchResumeCalls.push(params) },
    })
    assert.deepEqual(executed.resumed, [JOB_1])
    assert.equal(batchResumeCalls.length, 1)
    assert.equal(batchResumeCalls[0]!.target?.id, CONN_OPENAI)
    assert.equal(batchResumeCalls[0]!.reasoningTarget?.id, CONN_ANTHROPIC)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})

test('desktopBatchApi wires readSavedMethod, subscribeSavedMethod, and dual-target openBatchExtraction', async () => {
  const basePayload = makeBaseLoadPayload()
  const openedPayloads: Record<string, unknown>[] = []
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'providerConfigLoad') return basePayload as unknown as T
    if (method === 'providerConfigApply') {
      const rec = params as { config: ModelConfig; expectedConfigRevision?: number }
      assert.equal(typeof rec.expectedConfigRevision, 'number', 'providerConfigApply must include expectedConfigRevision (P4R5-6)')
      return { config: rec.config, configRevision: rec.expectedConfigRevision + 1 } as unknown as T
    }
    if (method === 'openBatchExtraction') {
      openedPayloads.push(params as Record<string, unknown>)
      return { batchExtractionId: BATCH_1, created: true } as unknown as T
    }
    throw new Error(`Unexpected IPC: ${method}`)
  }

  const providerConfigApi = createDesktopProviderConfigApi(invoke)
  const batchApi = createDesktopBatchApi(invoke, {
    getWorkspace: () => makeWorkspace(),
    providerConfigApi,
  })

  const initial = await batchApi.readSavedMethod()
  assert.equal(initial.config.extractionSettings.article?.grounding_overflow, 'windows')

  const updates: ModelConfig[] = []
  const unsub = batchApi.subscribeSavedMethod?.(cfg => updates.push(cfg))
  const nextConfig: ModelConfig = {
    ...basePayload.config,
    extractionSettings: {
      article: { ...REFERENCE_ARTICLE, grounding_overflow: 'skip' },
      catalog: { unified: {} },
    },
  }
  await providerConfigApi.apply({ config: nextConfig, keys: [], removedKeys: [] })
  unsub?.()
  assert.equal(updates.length, 1)
  assert.equal(updates[0]!.extractionSettings.article?.grounding_overflow, 'skip')

  await batchApi.openBatchExtraction({
    projectContextId: PROJECT_ID,
    schemaRevisionId: REV_1,
    strategy: 'CATALOG',
    sourceDocumentIds: [DOC_1],
    method: { models: null, settings: {} },
  })
  assert.equal(openedPayloads.length, 1)
  assert.equal((openedPayloads[0]!.target as Target).id, CONN_OPENAI)
  assert.equal((openedPayloads[0]!.reasoningTarget as Target).id, CONN_ANTHROPIC)
})

test('desktopProjectApi normalizes missing-manifest pageCount 0 to null (P3 follow-up)', async () => {
  const ws = makeWorkspace({
    projectSources: [
      { id: SRC_REV_1, documentId: DOC_1, name: 'unparsed.pdf', pageCount: 0 },
      { id: '44444444-4444-4444-8444-444444444402', documentId: '33333333-3333-4333-8333-333333333302', name: 'parsed.pdf', pageCount: 5 },
    ],
    sources: [
      { id: SRC_REV_1, documentId: DOC_1, name: 'unparsed.pdf', pageCount: 0, incompletePages: [] },
      { id: '44444444-4444-4444-8444-444444444402', documentId: '33333333-3333-4333-8333-333333333302', name: 'parsed.pdf', pageCount: 5, incompletePages: [] },
    ],
  })
  const projectApi = createDesktopProjectApi(async () => ws as never, { getWorkspace: () => ws })
  const detail = await projectApi.getProjectContextWithDocuments(PROJECT_ID)
  assert.equal(detail.sourceDocuments.find(d => d.sourceDocumentId === DOC_1)?.pageCount, null)
  assert.equal(detail.sourceDocuments.find(d => d.name === 'parsed.pdf')?.pageCount, 5)
  // Also test the projectSources branch (when projectId differs from workspace.projectId).
  const wsOtherActive = makeWorkspace({
    projectId: '22222222-2222-4222-8222-222222222299',
    projectSources: [
      { id: SRC_REV_1, projectId: PROJECT_ID, documentId: DOC_1, name: 'unparsed.pdf', pageCount: 0 },
      { id: '44444444-4444-4444-8444-444444444402', projectId: PROJECT_ID, documentId: '33333333-3333-4333-8333-333333333302', name: 'parsed.pdf', pageCount: 5 },
    ],
  })
  const projectApiOther = createDesktopProjectApi(async () => wsOtherActive as never, { getWorkspace: () => wsOtherActive })
  const detailOther = await projectApiOther.getProjectContextWithDocuments(PROJECT_ID)
  assert.equal(detailOther.sourceDocuments.find(d => d.sourceDocumentId === DOC_1)?.pageCount, null)
  assert.equal(detailOther.sourceDocuments.find(d => d.name === 'parsed.pdf')?.pageCount, 5)
})

test('ClaudeCodeRuntimePanel renders all states cleanly without PII or host paths', async () => {
  const dom = await setupJsdom()
  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(ClaudeCodeRuntimePanel, {
          initialState: 'not_installed',
          invoke: async () => ({ state: 'authenticated' }) as never,
        }),
      )
    })
    assert.match(dom.container.textContent ?? '', /Not installed/)
    assert.match(dom.container.textContent ?? '', /claude auth login/)
    const btn = dom.container.querySelector('button') as HTMLButtonElement
    await act(async () => { btn.click() })
    await flushTicks(3)
    assert.match(dom.container.textContent ?? '', /Signed in/)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})

test('P4-7: resolveAdmitTargets preserves distinct fields + reasoning targets when Inspector passes captured overrides', () => {
  const wsDual = makeWorkspace()
  // Captured dual-target pair forwarded by Inspector: MUST keep reasoningTarget (never suppress it!).
  const dual = resolveAdmitTargets(wsDual, TARGET_FIELDS, TARGET_REASONING)
  assert.deepEqual(dual, { target: TARGET_FIELDS, reasoningTarget: TARGET_REASONING })

  // Captured single-target pair (`null` reasoning override): MUST omit reasoningTarget so backend rejects mid-save reasoning swap.
  const singleCaptured = resolveAdmitTargets(wsDual, TARGET_FIELDS, null)
  assert.deepEqual(singleCaptured, { target: TARGET_FIELDS })

  // Unspecified reasoning override falls back to live reasoning target.
  const implicit = resolveAdmitTargets(wsDual, TARGET_FIELDS, undefined)
  assert.deepEqual(implicit, { target: TARGET_FIELDS, reasoningTarget: TARGET_REASONING })

  // Blocked distinct reasoning (missing session key) is surfaced explicitly.
  const wsBlockedReasoning = makeWorkspace({ sessionMissing: [CONN_ANTHROPIC] })
  assert.equal(blockedReasoningDestinationReason(wsBlockedReasoning), 'session')
})

test('P4-8: effectiveRoleTarget, assignedTarget, and destination resolve distinct models sharing one connection ID', () => {
  const chatTarget: Target = { ...TARGET_FIELDS, model: 'gpt-5-chat' }
  const schemaTarget: Target = { ...TARGET_FIELDS, model: 'gpt-5-schema' }
  const fieldsTarget: Target = { ...TARGET_FIELDS, model: 'gpt-5-fields' }
  const wsSharedConn = makeWorkspace({
    // Backend `connections` array holds only one representative model (fields) per connection ID.
    connections: [fieldsTarget],
    roles: {
      extract: fieldsTarget,
      fields: fieldsTarget,
      chat: chatTarget,
      schema: schemaTarget,
    },
    effectiveRoles: {
      extract: CONN_OPENAI,
      chat: CONN_OPENAI,
      schema: CONN_OPENAI,
    },
  })

  assert.equal(effectiveRoleTarget(wsSharedConn, 'chat')?.model, 'gpt-5-chat')
  assert.equal(assignedTarget(wsSharedConn, 'chat')?.model, 'gpt-5-chat')
  assert.equal(destination(wsSharedConn, 'chat')?.model, 'gpt-5-chat')
  assert.equal(effectiveRoleTarget(wsSharedConn, 'schema')?.model, 'gpt-5-schema')
  assert.equal(assignedTarget(wsSharedConn, 'schema')?.model, 'gpt-5-schema')
  assert.equal(effectiveRoleTarget(wsSharedConn, 'extract')?.model, 'gpt-5-fields')

  // Unset schema falls back to chat (NOT fields in connections); unset chat falls back to fields.
  const wsFallback = makeWorkspace({
    connections: [fieldsTarget],
    roles: { extract: fieldsTarget, fields: fieldsTarget, chat: chatTarget, schema: undefined },
    effectiveRoles: { extract: CONN_OPENAI, chat: CONN_OPENAI, schema: CONN_OPENAI },
  })
  assert.equal(effectiveRoleTarget(wsFallback, 'schema')?.model, 'gpt-5-chat')
})

test('P4-9 & P4-18: desktopDurableApi uses model-specific keys, preserves reasoning on settings-only saves, and combines dual-role limits', async () => {
  const fieldsBig: Target = { ...TARGET_FIELDS, model: 'gpt-5-fields', contextTokens: 128_000, maxTokens: 32_768 }
  const chatSameConn: Target = { ...TARGET_FIELDS, model: 'gpt-5-mini', contextTokens: 128_000, maxTokens: 16_000 }
  const reasoningSmall: Target = { ...TARGET_ALT, model: 'qwen3:8b', contextTokens: 32_768, maxTokens: 8_192 }
  const ws = makeWorkspace({
    connections: [fieldsBig, reasoningSmall],
    roles: { extract: fieldsBig, fields: fieldsBig, reasoning: reasoningSmall, chat: chatSameConn },
  })

  const listing = buildDesktopExtractionModelListing(ws)
  assert.ok(listing)
  const fieldsKey = encodeDesktopTargetDescriptorKey(fieldsBig)
  const chatKey = encodeDesktopTargetDescriptorKey(chatSameConn)
  const reasoningKey = encodeDesktopTargetDescriptorKey(reasoningSmall)
  assert.equal(listing.defaults.fields, fieldsKey)
  assert.equal(listing.defaults.reasoning, reasoningKey)
  assert.ok(listing.models.some(m => m.key === fieldsKey), 'Expected fields model key')
  assert.ok(listing.models.some(m => m.key === chatKey), 'Expected distinct model sharing the same connection ID')
  assert.equal(resolveDesktopTarget(ws, chatKey)?.model, 'gpt-5-mini')
  assert.equal(encodeDesktopTargetKey(CONN_OPENAI, 'gpt-5-fields'), `${CONN_OPENAI}::gpt-5-fields`)

  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const durableApi = createDesktopDurableApi(
    async <T,>(method: string, params: object = {}): Promise<T> => {
      calls.push({ method, params: params as Record<string, unknown> })
      return null as T
    },
    { getWorkspace: () => ws },
  )

  // Settings-only save (no targetId / reasoningTargetId) strips stale method.models and sends neither target nor reasoningTarget.
  await durableApi.saveSelection(JOB_1, {
    expectedVersion: 2,
    schemaRevisionId: REV_1,
    method: { models: { fields: CONN_OPENAI, reasoning: CONN_OPENAI }, settings: { unified: { overlap: 200 } } },
  })
  assert.equal(calls.at(-1)?.params.target, undefined)
  assert.equal(calls.at(-1)?.params.reasoningTarget, undefined)
  assert.equal((calls.at(-1)?.params.method as { models: unknown }).models, null)

  // Explicit reasoningTargetId: null clears reasoning to follow fields; explicit key resolves reasoningTarget.
  await durableApi.saveSelection(JOB_1, {
    expectedVersion: 3,
    schemaRevisionId: REV_1,
    method: { models: null, settings: { unified: {} } },
    reasoningTargetId: null,
  })
  assert.equal(calls.at(-1)?.params.reasoningTarget, null)

  await durableApi.saveSelection(JOB_1, {
    expectedVersion: 4,
    schemaRevisionId: REV_1,
    method: { models: null, settings: { unified: {} } },
    targetId: chatKey,
    reasoningTargetId: reasoningKey,
  })
  assert.equal((calls.at(-1)?.params.target as Target).model, 'gpt-5-mini')
  assert.equal((calls.at(-1)?.params.reasoningTarget as Target).model, 'qwen3:8b')

  // P4-18: combined limits across fields (128k/32k) and reasoning (32k/8k) return tightest bounds.
  assert.deepEqual(durableApi.getTargetLimits?.(fieldsKey, reasoningKey), {
    contextTokens: 32_768,
    maxTokens: 8_192,
  })
  assert.deepEqual(durableApi.getTargetLimits?.(fieldsKey, null), {
    contextTokens: 128_000,
    maxTokens: 32_768,
  })
})

test('P4-15 & P4-20: normalizeDesktopBaseUrl preserves stored keys on trailing-slash edits, and ProviderConfigPage reflects keychainAvailable: false & fallback labels', async () => {
  assert.equal(normalizeDesktopBaseUrl('openai', 'https://api.openai.com/v1/'), 'https://api.openai.com/v1')
  assert.equal(normalizeDesktopBaseUrl('openai', 'HTTPS://API.OPENAI.COM:443/v1/'), 'https://api.openai.com/v1')
  assert.equal(normalizeDesktopBaseUrl('ollama', ''), 'http://127.0.0.1:11434')
  assert.equal(normalizeDesktopBaseUrl('claude-code', 'anything'), null)

  const dom = await setupJsdom()
  dom.trapFetchAndStorage()
  setDefaultProviderConfigApiForbidden(true)
  const applyCalls: Array<Record<string, unknown>> = []
  const base = makeBaseLoadPayload()
  const loadPayload = {
    ...base,
    config: {
      ...base.config,
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: { fields: `${CONN_OPENAI}:gpt-5-mini` },
    },
    extractionRoutes: {
      fields: { connectionId: CONN_OPENAI, modelId: 'gpt-5-mini' },
      reasoning: null,
    },
    keychainAvailable: false,
  }
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'providerConfigLoad') return loadPayload as unknown as T
    if (method === 'providerConfigProbe') {
      return { checkedAt: '2026-12-18T10:00:00Z', status: 'connected', message: 'Connected', catalog: [{ id: 'gpt-5-mini', label: 'gpt-5-mini' }] } as unknown as T
    }
    if (method === 'providerConfigApply') {
      const rec = params as Record<string, unknown>
      assert.equal(typeof rec.expectedConfigRevision, 'number', 'providerConfigApply must include expectedConfigRevision (P4R5-6)')
      applyCalls.push(rec)
      return { config: (rec as { config: ModelConfig }).config, configRevision: (rec.expectedConfigRevision as number) + 1 } as unknown as T
    }
    if (method === 'claudeAuthStatus' || method === 'codexAuthStatus') {
      return { state: 'authenticated' } as unknown as T
    }
    throw new Error(`Unexpected IPC: ${method}`)
  }
  const providerConfigApi = createDesktopProviderConfigApi(invoke)
  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ProviderConfigApiProvider,
          { api: providerConfigApi },
          React.createElement(Connections, { onClose: () => {} }),
        ),
      )
    })
    await flushTicks(8)

    // P4-20: Step 2 reports following Field values instead of "No model configured".
    assert.match(dom.container.textContent ?? '', /follow Field values/i)
    assert.match(dom.container.textContent ?? '', /OpenAI Primary · gpt-5-mini/)

    // P4-15: Trailing slash edit on saved OpenAI connection keeps saved key and sends removedKeys: [].
    const connTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('Connections')) as HTMLButtonElement
    await act(async () => { connTab.click() })
    await flushTicks(4)
    const baseUrlInput = [...dom.container.querySelectorAll('input')].find(i => i.closest('label')?.textContent?.includes('Base URL')) as HTMLInputElement
    assert.ok(baseUrlInput)
    await act(async () => { setInputValue(baseUrlInput, 'https://api.openai.com/v1/') })
    await flushTicks(4)
    assert.match(dom.container.textContent ?? '', /Key active for this session/)
    const applyBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
    await act(async () => { applyBtn.click() })
    await flushTicks(4)
    assert.equal(applyCalls.length, 1)
    assert.deepEqual(applyCalls[0]!.removedKeys, [])

    // P4-20: With keychainAvailable: false, Replace disables Remember key checkbox.
    const replaceBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Replace') as HTMLButtonElement
    await act(async () => { replaceBtn.click() })
    await flushTicks(3)
    const rememberCb = dom.container.querySelector('input[type="checkbox"]') as HTMLInputElement
    assert.ok(rememberCb)
    assert.equal(rememberCb.disabled, true)
    assert.equal(rememberCb.checked, false)
    assert.match(dom.container.textContent ?? '', /System keychain is unavailable/i)
  } finally {
    await act(async () => { root.unmount() })
    setDefaultProviderConfigApiForbidden(false)
    dom.cleanup()
  }
})

test('P4-21: SetupWizard/NewConnection fetches Claude Code models via listModels and disables actions on model-less saved connections', async () => {
  const dom = await setupJsdom()
  const listCalls: Array<Record<string, unknown>> = []
  ;(dom.win as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (_cmd: string, args: { method: string; params?: Record<string, unknown> }) => {
      if (args.method === 'listModels') {
        listCalls.push(args.params ?? {})
        return [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-1' }]
      }
      if (args.method === 'keychainStatus') return { state: 'available' }
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }

  const modellessConn: Target = {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    provider: 'openai',
    model: '',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered',
    contextTokens: 128_000,
    maxTokens: 16_000,
  }
  const ws = makeWorkspace({
    connections: [TARGET_FIELDS, modellessConn],
  })

  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: ws,
              work: async () => true,
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(
            'div',
            null,
            React.createElement(NewConnection, { initialProvider: 'claude-code' }),
            React.createElement(RoleAssignmentsSection),
            React.createElement(SavedConnectionsSection),
          ),
        ),
      )
    })
    await flushTicks(4)

    // 1. Clicking Fetch models for claude-code invokes listModels({ providerId: 'claude-code' }) and populates dropdown!
    const fetchBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Fetch models')) as HTMLButtonElement
    assert.ok(fetchBtn, 'Expected Fetch models button for claude-code')
    await act(async () => { fetchBtn.click() })
    await flushTicks(4)
    assert.equal(listCalls.length, 1)
    assert.equal(listCalls[0]!.providerId, 'claude-code')
    assert.match(dom.container.textContent ?? '', /claude-sonnet-4-5/)

    // 2. RoleAssignmentsSection omits model-less connections from role selects.
    const roleSelects = [...dom.container.querySelectorAll<HTMLSelectElement>('select[aria-label="Extraction"]')]
    assert.equal(roleSelects.length, 1)
    const optionValues = [...roleSelects[0]!.options].map(opt => opt.value)
    assert.ok(optionValues.includes(TARGET_FIELDS.id))
    assert.ok(!optionValues.includes(modellessConn.id), 'Model-less connection must not appear in legacy role select')

    // 3. SavedConnectionsSection disables Use for all and Test connection on the model-less card while keeping them enabled on TARGET_FIELDS.
    const headings = [...dom.container.querySelectorAll('h4')]
    const modellessCard = headings.find(h => h.textContent?.includes('No model selected'))?.closest('section')
    assert.ok(modellessCard, 'Expected card labeled No model selected')
    const useAllBtn = [...modellessCard.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Use for all') as HTMLButtonElement
    const testBtn = [...modellessCard.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Test connection') as HTMLButtonElement
    assert.equal(useAllBtn.disabled, true, 'Use for all must be disabled on model-less connection')
    assert.equal(testBtn.disabled, true, 'Test connection must be disabled on model-less connection')

    const validCard = headings.find(h => h.textContent?.includes('gpt-5-mini'))?.closest('section')
    assert.ok(validCard)
    const validUseAllBtn = [...validCard.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Use for all') as HTMLButtonElement
    assert.equal(validUseAllBtn.disabled, false)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})

test('P4R2-1 & P4R2-4: original-target resume binds selectionId + controlVersion and executeBatchResume uses single resumeBatch RPC', async () => {
  const SEL_1 = '99999999-9999-4999-8999-999999999901'
  const job: DesktopJobSummary = {
    id: JOB_1,
    state: 'paused',
    intent: 'PAUSE',
    unknown: 1,
    controlVersion: 5,
    inputs: {
      sourceRevisionId: SRC_REV_1,
      sourceName: 'Study.pdf',
      schemaRevisionId: REV_1,
      selectionId: SEL_1,
      target: TARGET_FIELDS,
      reasoningTarget: TARGET_ALT,
    },
    counts: { total: 10, settled: 4, failed: 0 },
  }
  const send = buildResumeConsentSend(job, [], [])
  assert.equal(send.selectionId, SEL_1)
  assert.equal(send.controlVersion, 5)

  const originalParams = buildResumeConsentParams(
    JOB_1,
    1,
    undefined,
    undefined,
    { selectionId: SEL_1, controlVersion: 5 },
  )
  assert.equal(originalParams.confirmedOriginalTarget, true)
  assert.equal(originalParams.expectedSelectionId, SEL_1)
  assert.equal(originalParams.expectedControlVersion, 5)
  assert.equal(originalParams.confirmedUnknown, true)

  // executeBatchResume invokes a single resumeBatch call and skips jobs whose selectionId or controlVersion drifted.
  const JOB_2 = '88888888-8888-4888-8888-888888888802'
  const DOC_2 = '33333333-3333-4333-8333-333333333302'
  const SRC_REV_2 = '44444444-4444-4444-8444-444444444402'
  const SEL_2 = '99999999-9999-4999-8999-999999999902'
  const job2: DesktopJobSummary = {
    ...job,
    id: JOB_2,
    controlVersion: 2,
    unknown: 0,
    inputs: {
      ...job.inputs,
      sourceRevisionId: SRC_REV_2,
      sourceName: 'Study2.pdf',
      selectionId: SEL_2,
    },
  }
  const ws = makeWorkspace({
    projectSources: [
      { projectId: PROJECT_ID, id: SRC_REV_1, documentId: DOC_1, name: 'Study.pdf' },
      { projectId: PROJECT_ID, id: SRC_REV_2, documentId: DOC_2, name: 'Study2.pdf' },
    ],
    jobs: [job, job2],
    roles: { extract: TARGET_FIELDS, fields: TARGET_FIELDS, reasoning: TARGET_ALT },
  })
  const summary = buildBatchConsentSummary(
    {
      kind: 'resume',
      projectContextId: PROJECT_ID,
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1, DOC_2],
      batch: {
        batchExtractionId: BATCH_1,
        projectContextId: PROJECT_ID,
        schemaRevisionId: REV_1,
        extractionSchemaId: SCHEMA_ID,
        extractionSchemaName: 'Ledger Template',
        schemaRevisionNumber: 1,
        strategy: 'CATALOG',
        executionStatus: 'PAUSED',
        createdAt: '2026-12-18T10:00:00.000Z',
        trial: false,
        members: [
          { extractionId: JOB_1, sourceDocumentId: DOC_1, sourceRepresentationRevisionId: SRC_REV_1, executionStatus: 'PAUSED', completed: false, reviewable: false, missingCount: 0, currentReview: null },
          { extractionId: JOB_2, sourceDocumentId: DOC_2, sourceRepresentationRevisionId: SRC_REV_2, executionStatus: 'PAUSED', completed: false, reviewable: false, missingCount: 0, currentReview: null },
        ],
      },
    },
    ws,
  )
  assert.equal(summary.resumableJobs.length, 2)
  assert.equal(summary.resumableJobs[0]!.selectionId, SEL_1)
  assert.equal(summary.resumableJobs[0]!.controlVersion, 5)
  assert.equal(summary.resumableJobs[0]!.documentId, DOC_1)

  // Mutate job2's controlVersion before execution to verify drift skipping!
  const driftedWs: DesktopWorkspaceState = {
    ...ws,
    jobs: [job, { ...job2, controlVersion: 99 }],
  }
  const batchCalls: Array<{ items: Array<Record<string, unknown>> }> = []
  const execResult = await executeBatchResume({
    workspace: driftedWs,
    decision: {
      batchId: BATCH_1,
      confirmedUnknown: true,
      switchToCurrentTarget: false,
      consentedJobs: summary.resumableJobs,
    },
    callResumeBatch: async params => {
      batchCalls.push(params as unknown as { items: Array<Record<string, unknown>> })
      return { results: [{ id: JOB_1, documentId: DOC_1, ok: true }] }
    },
  })
  assert.equal(batchCalls.length, 1, 'Expected single resumeBatch RPC')
  assert.equal(batchCalls[0]!.items.length, 1, 'Drifted job2 must be skipped')
  assert.equal(batchCalls[0]!.items[0]!.id, JOB_1)
  assert.equal(batchCalls[0]!.items[0]!.documentId, DOC_1)
  assert.equal(batchCalls[0]!.items[0]!.expectedSelectionId, SEL_1)
  assert.equal(batchCalls[0]!.items[0]!.expectedControlVersion, 5)
  assert.equal(batchCalls[0]!.items[0]!.confirmedOriginalTarget, true)
  assert.equal(batchCalls[0]!.items[0]!.confirmedUnknown, true)
  assert.equal(batchCalls[0]!.items[0]!.confirmUnknownCalls, true)
  assert.deepEqual(execResult.resumed, [JOB_1])
  assert.deepEqual(execResult.skippedChanged, ['Study2.pdf'])
})

test('P4R2-6, P4R2-13, P4R2-19 & P4R2-21: Desktop URL canonicalization, percent-encoding, typed-key probe suppression, full descriptor isolation, and unambiguous route labels', async () => {
  // P4R2-19: Suffix canonicalization matches apps/desktop/src/connections.ts
  assert.equal(
    normalizeDesktopBaseUrl('openai-compatible', 'https://gw.example/v1/chat/completions/'),
    'https://gw.example/v1',
  )
  assert.equal(
    normalizeDesktopBaseUrl('vllm', 'https://gw.example/v1/chat/completions'),
    'https://gw.example/v1',
  )
  assert.equal(
    normalizeDesktopBaseUrl('ollama', 'http://127.0.0.1:11434/api/tags/'),
    'http://127.0.0.1:11434',
  )
  assert.equal(
    normalizeDesktopBaseUrl('ollama', 'http://127.0.0.1:11434/api/chat'),
    'http://127.0.0.1:11434',
  )
  // Valid UTF-8 percent-encoded path is accepted; encoded delimiters/control/malformed % are rejected.
  assert.equal(desktopBaseUrlIssue('openai-compatible', 'https://gw.example/caf%C3%A9/v1'), null)
  assert.notEqual(desktopBaseUrlIssue('openai-compatible', 'https://gw.example/v1%2fadmin'), null)
  assert.notEqual(desktopBaseUrlIssue('openai-compatible', 'https://gw.example/v1%00'), null)
  assert.notEqual(desktopBaseUrlIssue('openai-compatible', 'https://gw.example/v1%20bad'), null)
  assert.notEqual(desktopBaseUrlIssue('openai-compatible', 'https://gw.example/v1%ZZ'), null)

  // P4R2-6: Typed replacement key on saved remote HTTP endpoint must NOT auto-probe; loopback may.
  const savedMap = new Map<string, { provider: 'openai' | 'ollama'; baseUrl: string | null }>([
    [CONN_OPENAI, { provider: 'openai', baseUrl: 'https://api.openai.com/v1' }],
    [CONN_OLLAMA, { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' }],
  ])
  assert.equal(
    shouldAutoProbeDesktopConnection(
      { id: CONN_OPENAI, provider: 'openai', baseUrl: 'https://api.openai.com/v1' },
      savedMap,
      { hasTypedKey: false },
    ),
    true,
  )
  assert.equal(
    shouldAutoProbeDesktopConnection(
      { id: CONN_OPENAI, provider: 'openai', baseUrl: 'https://api.openai.com/v1' },
      savedMap,
      { hasTypedKey: true },
    ),
    false,
  )
  assert.equal(
    shouldAutoProbeDesktopConnection(
      { id: CONN_OLLAMA, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/api/tags' },
      savedMap,
      { hasTypedKey: true },
    ),
    true,
  )

  // P4R2-13: Full descriptor key NEVER resolves to a modified live connection, and getTargetLimits preserves historical limits.
  const liveConn: Target = {
    id: CONN_OPENAI,
    provider: 'openai-compatible',
    model: 'shared-model',
    baseUrl: 'https://new.example/v1',
    credential: 'remembered',
    contextTokens: 128_000,
    maxTokens: 32_768,
  }
  const historicalConn: Target = {
    ...liveConn,
    baseUrl: 'https://old.example/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
  }
  const liveKey = encodeDesktopTargetDescriptorKey(liveConn)
  const histKey = encodeDesktopTargetDescriptorKey(historicalConn)
  assert.notEqual(liveKey, histKey)
  const wsLive = makeWorkspace({
    connections: [liveConn],
    roles: { extract: liveConn, fields: liveConn },
  })
  assert.equal(resolveDesktopTarget(wsLive, liveKey)?.baseUrl, 'https://new.example/v1')
  assert.equal(resolveDesktopTarget(wsLive, histKey), undefined, 'Modified live connection must never silently satisfy historical descriptor key')

  const saveCalls: Array<Record<string, unknown>> = []
  const durableApi = createDesktopDurableApi(
    async <T,>(_method: string, params: object = {}): Promise<T> => {
      saveCalls.push(params as Record<string, unknown>)
      return null as T
    },
    { getWorkspace: () => wsLive },
  )
  assert.deepEqual(durableApi.getTargetLimits?.(histKey, null), {
    contextTokens: 32_768,
    maxTokens: 8_192,
  })
  await durableApi.saveSelection(JOB_1, {
    expectedVersion: 4,
    expectedControlVersion: 4,
    schemaRevisionId: REV_1,
    method: { models: null, settings: { unified: {} } },
  })
  assert.equal(saveCalls[0]!.expectedControlVersion, 4)

  // P4R2-21: formatDesktopExtractionModelKey disambiguates shared-connection hashed keys using explicit role + extractionRoutes.
  const conns: ModelConnection[] = [
    { id: CONN_OPENAI, name: 'Primary OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
  ]
  const routes = {
    fields: { connectionId: CONN_OPENAI, modelId: 'very-long-model-a' },
    reasoning: { connectionId: CONN_OPENAI, modelId: 'very-long-model-b' },
  }
  assert.equal(
    formatDesktopExtractionModelKey(`${CONN_OPENAI}#aaa`, null, conns, routes, 'fields'),
    'Primary OpenAI · very-long-model-a',
  )
  assert.equal(
    formatDesktopExtractionModelKey(`${CONN_OPENAI}#bbb`, null, conns, routes, 'reasoning'),
    'Primary OpenAI · very-long-model-b',
  )
})

test('P4R2-20 & P4R2-21: model-less Restore session uses connectionId and retains key on failure; RoleAssignmentsSection displays true role model & protects separate Reasoning; CLI panels trigger onRefreshModels', async () => {
  const dom = await setupJsdom()
  const ipcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  let failReauth = true
  ;(dom.win as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (_cmd: string, args: { method: string; params?: Record<string, unknown> }) => {
      ipcCalls.push({ method: args.method, params: args.params ?? {} })
      if (args.method === 'reauthorize') {
        if (failReauth) throw new Error('credential_rejected')
        return null
      }
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }

  const fieldsConn: Target = {
    id: CONN_OPENAI,
    provider: 'openai',
    model: 'gpt-5-fields',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered',
    contextTokens: 128_000,
    maxTokens: 16_000,
  }
  const chatSameConn: Target = { ...fieldsConn, model: 'gpt-5-chat-special' }
  const reasoningDiff: Target = { ...TARGET_ALT, model: 'o3-reasoning' }
  const modellessSessionConn: Target = {
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    provider: 'openai',
    model: '',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session',
    contextTokens: 128_000,
    maxTokens: 16_000,
  }
  const ws = makeWorkspace({
    connections: [fieldsConn, reasoningDiff, modellessSessionConn],
    sessionMissing: [modellessSessionConn.id],
    roles: {
      extract: fieldsConn,
      fields: fieldsConn,
      reasoning: reasoningDiff,
      chat: chatSameConn,
    },
  })

  let openedConfigureModels = 0
  let claudeRefreshes = 0
  let codexRefreshes = 0
  let codexSignedIn = false
  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: ws,
              work: async (_label, op) => {
                try {
                  await op()
                  return true
                } catch {
                  return false
                }
              },
              busy: '',
              error: '',
              notice: '',
              connect: () => { openedConfigureModels += 1 },
            },
          },
          React.createElement(
            'div',
            null,
            React.createElement(RoleAssignmentsSection),
            React.createElement(SavedConnectionsSection),
            React.createElement(ClaudeCodeRuntimePanel, {
              initialState: 'unauthenticated',
              invoke: async <T,>(method: string) => {
                if (method === 'claudeAuthStatus') return { state: 'authenticated' } as unknown as T
                return null as T
              },
              onRefreshModels: () => { claudeRefreshes += 1 },
            }),
            React.createElement(CodexProviderRuntimePanel, {
              initialRuntime: {
                supported: true,
                state: 'ready',
                installedVersion: '0.1.0',
                latestVersion: '0.1.0',
                partialBytes: 0,
                offer: null,
                operation: null,
              } as never,
              invoke: async <T,>(method: string) => {
                if (method === 'codexAuthStatus') {
                  return { state: codexSignedIn ? 'authenticated' : 'unauthenticated' } as unknown as T
                }
                if (method === 'codexLoginStart') {
                  codexSignedIn = true
                  return { loginId: 'login-1', authUrl: 'https://auth.openai.com/device' } as unknown as T
                }
                if (method === 'openCodexLoginUrl') return null as T
                return null as T
              },
              onRefreshModels: () => { codexRefreshes += 1 },
            }),
          ),
        ),
      )
    })
    await flushTicks(6)

    // 1. RoleAssignmentsSection shows Chat's true role-specific model (gpt-5-chat-special), not gpt-5-fields!
    const chatSelect = dom.container.querySelector<HTMLSelectElement>('select[aria-label="Chat"]')
    assert.ok(chatSelect)
    const selectedChatOption = chatSelect.options[chatSelect.selectedIndex]
    assert.match(selectedChatOption?.textContent ?? '', /gpt-5-chat-special/)

    // 2. RoleAssignmentsSection disables single-slot Extraction select when separate Reasoning is active and surfaces Configure models button!
    const extractSelect = dom.container.querySelector<HTMLSelectElement>('select[aria-label="Extraction"]')
    assert.ok(extractSelect)
    assert.equal(extractSelect.disabled, true, 'Extraction select must be locked while separate Reasoning route is active')
    assert.match(dom.container.textContent ?? '', /Separate Reasoning model active:.*o3-reasoning/)
    const cfgBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Configure models') as HTMLButtonElement
    assert.ok(cfgBtn)
    await act(async () => { cfgBtn.click() })
    assert.equal(openedConfigureModels, 1)

    // 3. Model-less Restore session submits { connectionId, apiKey }, keeps key on failure, resets ONLY on success!
    const sessionInput = dom.container.querySelector<HTMLInputElement>('input[name="sessionKey"]')
    const restoreBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Restore session') as HTMLButtonElement
    assert.ok(sessionInput && restoreBtn)
    await act(async () => {
      setInputValue(sessionInput, 'sk-session-retry-123')
    })
    await act(async () => {
      restoreBtn.closest('form')!.dispatchEvent(new dom.win.Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushTicks(4)
    assert.equal(ipcCalls.length, 1)
    assert.equal(ipcCalls[0]!.method, 'reauthorize')
    assert.deepEqual(ipcCalls[0]!.params, {
      connectionId: modellessSessionConn.id,
      apiKey: 'sk-session-retry-123',
      expectedProvider: 'openai',
      expectedBaseUrl: 'https://api.openai.com/v1',
    })
    assert.equal(sessionInput.value, 'sk-session-retry-123', 'Failed reauthorize must NOT wipe the typed session key')

    // Now succeed -> form resets cleanly!
    failReauth = false
    await act(async () => {
      restoreBtn.closest('form')!.dispatchEvent(new dom.win.Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushTicks(4)
    assert.equal(ipcCalls.length, 2)
    assert.equal(sessionInput.value, '', 'Successful reauthorize must reset the session key input')

    // 4. ClaudeCodeRuntimePanel Refresh status triggers onRefreshModels!
    const refreshClaudeBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Refresh status')) as HTMLButtonElement
    assert.ok(refreshClaudeBtn)
    await act(async () => { refreshClaudeBtn.click() })
    await flushTicks(4)
    assert.equal(claudeRefreshes, 1)

    // 5. CodexProviderRuntimePanel sign-in completion poll triggers onRefreshModels!
    const signInCodexBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Sign in with Codex')) as HTMLButtonElement
    assert.ok(signInCodexBtn)
    await act(async () => { signInCodexBtn.click() })
    await flushTicks(4)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1150))
    })
    await flushTicks(4)
    assert.equal(codexRefreshes, 1)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})

test('P4R3-10 & P4R3-15: idempotent RFC 3986 URL canonicalization and Setup saveAndAssignConnection preserves separate Reasoning', async () => {
  // P4R3-10: Lowercase UTF-8 percent-hex and unreserved percent-escapes canonicalize idempotently and pass validation.
  const cafeLower = 'https://example.test/caf%c3%a9/v1'
  const cafeCanon = normalizeDesktopBaseUrl('openai-compatible', cafeLower)
  assert.equal(cafeCanon, 'https://example.test/caf%C3%A9/v1')
  assert.equal(normalizeDesktopBaseUrl('openai-compatible', cafeCanon), cafeCanon)
  assert.equal(normalizeDesktopBaseUrl('openai-compatible', 'https://example.test/café/v1'), cafeCanon)
  assert.equal(desktopBaseUrlIssue('openai-compatible', cafeLower), null)

  const dashEscaped = 'https://example.test/gate%2Dway/v1'
  const dashCanon = normalizeDesktopBaseUrl('openai-compatible', dashEscaped)
  assert.equal(dashCanon, 'https://example.test/gate-way/v1')
  assert.equal(normalizeDesktopBaseUrl('openai-compatible', dashCanon), dashCanon)
  assert.equal(desktopBaseUrlIssue('openai-compatible', dashEscaped), null)

  // P4R3-15: With separate Fields=A and Reasoning=B, adding connection C in Setup must NOT call assign({ extract: C }).
  const fieldsA: Target = { ...TARGET_FIELDS, model: 'gpt-5-fields' }
  const reasoningB: Target = { ...TARGET_ALT, model: 'o3-reasoning' }
  const addedC: Target = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    provider: 'openai',
    model: 'gpt-5-new',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session',
    contextTokens: 128_000,
    maxTokens: 16_000,
  }
  assert.equal(hasSeparateReasoningRoute({ fields: fieldsA, extract: fieldsA, reasoning: reasoningB }), true)
  assert.equal(hasSeparateReasoningRoute({ fields: fieldsA, extract: fieldsA, reasoning: fieldsA }), false)

  const callsAllAssigned: Array<{ method: string; params: Record<string, unknown> }> = []
  await saveAndAssignConnection(
    async <T,>(method: string, params: object = {}) => {
      callsAllAssigned.push({ method, params: params as Record<string, unknown> })
      return addedC as unknown as T
    },
    { provider: 'openai', model: 'gpt-5-new', apiKey: 'sk-test', remember: false },
    { fields: fieldsA, extract: fieldsA, reasoning: reasoningB, chat: fieldsA, schema: fieldsA },
  )
  assert.deepEqual(
    callsAllAssigned.map(c => c.method),
    ['addConnection'],
    'When chat & schema are set and separate Reasoning exists, saveAndAssignConnection must not overwrite extract',
  )

  const callsUnsetChat: Array<{ method: string; params: Record<string, unknown> }> = []
  await saveAndAssignConnection(
    async <T,>(method: string, params: object = {}) => {
      callsUnsetChat.push({ method, params: params as Record<string, unknown> })
      return addedC as unknown as T
    },
    { provider: 'openai', model: 'gpt-5-new', apiKey: 'sk-test', remember: false },
    { fields: fieldsA, extract: fieldsA, reasoning: reasoningB, chat: undefined, schema: undefined },
  )
  assert.equal(callsUnsetChat.length, 2)
  assert.deepEqual(callsUnsetChat[1]!.params, { chat: addedC.id, schema: addedC.id, onlyIfUnset: ['chat', 'schema'] })
})

test('P4R5-4 & P4R5-8: SavedConnectionsSection Use for all passes replaceSeparateReasoning: true, while Setup saveAndAssignConnection passes onlyIfUnset without replacing separate Reasoning', async () => {
  const dom = await setupJsdom()
  const ipcCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  ;(dom.win as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (_cmd: string, args: { method: string; params?: Record<string, unknown> }) => {
      ipcCalls.push({ method: args.method, params: args.params ?? {} })
      return null
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
  }

  const ws = makeWorkspace({
    connections: [TARGET_FIELDS, TARGET_REASONING, TARGET_ALT],
    roles: {
      extract: TARGET_FIELDS,
      fields: TARGET_FIELDS,
      reasoning: TARGET_REASONING,
      chat: TARGET_FIELDS,
      schema: TARGET_FIELDS,
    },
  })

  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: ws,
              work: async (_label, op) => {
                await op()
                return true
              },
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(SavedConnectionsSection),
        ),
      )
    })
    await flushTicks(4)

    // P4R5-4: Clicking "Use for all" on local Ollama C while separate Fields A + remote Reasoning B are active
    // MUST pass replaceSeparateReasoning: true so both Fields and Reasoning switch to C.
    const ollamaCard = [...dom.container.querySelectorAll('section')].find(
      s => s.querySelector('h4')?.textContent?.includes('qwen3:8b'),
    )
    assert.ok(ollamaCard, 'Expected saved connection card for local Ollama C')
    const useForAllBtn = [...ollamaCard.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Use for all') as HTMLButtonElement
    assert.ok(useForAllBtn && !useForAllBtn.disabled)
    await act(async () => { useForAllBtn.click() })
    await flushTicks(3)
    assert.equal(ipcCalls.length, 1)
    assert.equal(ipcCalls[0]!.method, 'assign')
    assert.deepEqual(ipcCalls[0]!.params, {
      chat: CONN_OLLAMA,
      schema: CONN_OLLAMA,
      extract: CONN_OLLAMA,
      replaceSeparateReasoning: true,
    })
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }

  // P4R5-8: Automatic Setup saveAndAssignConnection marks unset chat/schema with onlyIfUnset (and never sets replaceSeparateReasoning).
  const callsUnsetBoth: Array<{ method: string; params: Record<string, unknown> }> = []
  await saveAndAssignConnection(
    async <T,>(method: string, params: object = {}) => {
      callsUnsetBoth.push({ method, params: params as Record<string, unknown> })
      return TARGET_ALT as unknown as T
    },
    { provider: 'ollama', model: 'qwen3:8b' },
    {},
  )
  assert.deepEqual(callsUnsetBoth[1], {
    method: 'assign',
    params: { extract: CONN_OLLAMA, chat: CONN_OLLAMA, schema: CONN_OLLAMA, onlyIfUnset: ['chat', 'schema'] },
  })

  const callsOnlyChatUnset: Array<{ method: string; params: Record<string, unknown> }> = []
  await saveAndAssignConnection(
    async <T,>(method: string, params: object = {}) => {
      callsOnlyChatUnset.push({ method, params: params as Record<string, unknown> })
      return TARGET_ALT as unknown as T
    },
    { provider: 'ollama', model: 'qwen3:8b' },
    { schema: TARGET_FIELDS },
  )
  assert.deepEqual(callsOnlyChatUnset[1], {
    method: 'assign',
    params: { extract: CONN_OLLAMA, chat: CONN_OLLAMA, onlyIfUnset: ['chat'] },
  })

  const callsExtractOnly: Array<{ method: string; params: Record<string, unknown> }> = []
  await saveAndAssignConnection(
    async <T,>(method: string, params: object = {}) => {
      callsExtractOnly.push({ method, params: params as Record<string, unknown> })
      return TARGET_ALT as unknown as T
    },
    { provider: 'ollama', model: 'qwen3:8b' },
    { extract: TARGET_FIELDS, fields: TARGET_FIELDS, reasoning: TARGET_FIELDS, chat: TARGET_FIELDS, schema: TARGET_FIELDS },
  )
  assert.deepEqual(callsExtractOnly[1], {
    method: 'assign',
    params: { extract: CONN_OLLAMA },
  })
})

test('P4R6-8: sameTarget, isTargetRecoverable, BatchConsentDialog, executeBatchResume, and resolveDesktopTarget treat historical %3b and canonical %3B endpoints as unchanged while rejecting literal ;', async () => {
  const CONN_TENANT = '11111111-1111-4111-8111-111111111199'
  const legacyTarget: Target = {
    id: CONN_TENANT,
    provider: 'openai-compatible',
    model: 'tenant-model',
    baseUrl: 'https://example.test/tenant%3bblue/v1',
    credential: 'remembered',
    contextTokens: 64_000,
    maxTokens: 8_192,
  }
  const canonicalTarget: Target = {
    ...legacyTarget,
    baseUrl: 'https://example.test/tenant%3Bblue/v1',
  }
  const literalSemicolonTarget: Target = {
    ...legacyTarget,
    baseUrl: 'https://example.test/tenant;blue/v1',
  }

  // 1. sameTarget & resolveDesktopTarget accept %3b <-> %3B and reject literal ;
  assert.equal(sameTarget(canonicalTarget, legacyTarget), true)
  assert.equal(sameTarget(canonicalTarget, literalSemicolonTarget), false)

  const wsCanonicalLive = makeWorkspace({
    connections: [canonicalTarget],
    connectionRecords: [
      { id: CONN_TENANT, name: 'Tenant GW', provider: 'openai-compatible', baseUrl: canonicalTarget.baseUrl, credential: 'remembered', state: 'active' },
    ],
    roles: { extract: canonicalTarget, fields: canonicalTarget, chat: canonicalTarget, schema: canonicalTarget },
  })
  assert.equal(
    resolveDesktopTarget(wsCanonicalLive, encodeDesktopTargetDescriptorKey(legacyTarget))?.baseUrl,
    canonicalTarget.baseUrl,
  )
  assert.equal(
    resolveDesktopTarget(wsCanonicalLive, encodeDesktopTargetDescriptorKey(literalSemicolonTarget)),
    undefined,
  )

  // 2. Live route switched to Ollama while canonical %3B connection remains active:
  //    historical %3b batch job MUST stay recoverable (NOT marked removed / NOT forced into cleanRestart: true)!
  const pausedLegacyJob: DesktopJobSummary = {
    id: JOB_1,
    documentId: DOC_1,
    extractionSchemaId: SCHEMA_ID,
    schemaRevisionNumber: 1,
    schemaRecordScope: 'records',
    schemaRecordDescription: 'Archival ledger',
    schemaName: 'Ledger Template',
    state: 'paused',
    intent: 'PAUSE',
    version: 1,
    controlVersion: 2,
    createdAt: '2026-12-16T09:00:00.000Z',
    error: null,
    unknown: 0,
    total: 4,
    saved: 2,
    reviewed: false,
    inputs: {
      mode: 'batch',
      batchId: BATCH_1,
      projectId: PROJECT_ID,
      schemaRevisionId: REV_1,
      sourceRevisionId: SRC_REV_1,
      sourceName: 'folio-01.pdf',
      target: legacyTarget,
    },
  }
  const wsSwitchedLive = makeWorkspace({
    jobs: [pausedLegacyJob],
    connections: [TARGET_ALT, canonicalTarget],
    connectionRecords: [
      { id: CONN_OLLAMA, name: 'Local Ollama', provider: 'ollama', baseUrl: TARGET_ALT.baseUrl, credential: 'none', state: 'active' },
      { id: CONN_TENANT, name: 'Tenant GW', provider: 'openai-compatible', baseUrl: canonicalTarget.baseUrl, credential: 'remembered', state: 'active' },
    ],
    roles: { extract: TARGET_ALT, fields: TARGET_ALT, chat: TARGET_ALT, schema: TARGET_ALT },
  })

  assert.equal(isTargetRecoverable(wsSwitchedLive, legacyTarget), true)
  assert.equal(isTargetRecoverable(wsSwitchedLive, literalSemicolonTarget), false)

  const summary = buildBatchConsentSummary(
    {
      kind: 'resume',
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1],
      batch: {
        batchExtractionId: BATCH_1,
        projectContextId: PROJECT_ID,
        schemaRevisionId: REV_1,
        extractionSchemaId: SCHEMA_ID,
        extractionSchemaName: 'Ledger Template',
        schemaRevisionNumber: 1,
        strategy: 'CATALOG',
        createdAt: '2026-12-16T09:00:00.000Z',
        members: [
          {
            extractionId: JOB_1,
            sourceDocumentId: DOC_1,
            sourceRepresentationRevisionId: SRC_REV_1,
            sourceDocumentName: 'folio-01.pdf',
            executionStatus: 'PAUSED',
            reviewed: false,
            extractedValueCount: 2,
          },
        ],
      } as never,
    },
    wsSwitchedLive,
  )
  assert.equal(summary.mismatchedCount, 1)
  assert.equal(summary.unrecoverableOriginalCount, 0, 'Historical %3b job must remain recoverable against canonical %3B connection')
  assert.equal(summary.destinations[0]!.recoverable, true)

  // BatchConsentDialog enables Confirm using the original destination without forcing switchToCurrentTarget / cleanRestart.
  const dom = await setupJsdom()
  const root = dom.createRoot(dom.container)
  let resolved: { confirmed: boolean; switchToCurrentTarget: boolean } | null = null
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: wsSwitchedLive,
              work: async () => true,
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(BatchConsentDialog, {
            summary,
            currentTarget: TARGET_ALT,
            onResolve: res => { resolved = res },
          }),
        ),
      )
    })
    await flushTicks(3)
    assert.doesNotMatch(dom.container.textContent ?? '', /\(removed\)/)
    const confirmBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Resume 1 document')) as HTMLButtonElement
    assert.ok(confirmBtn && !confirmBtn.disabled, 'Confirm button must remain enabled for recoverable %3b original destination')
    await act(async () => { confirmBtn.click() })
    assert.equal(resolved?.confirmed, true)
    assert.equal(resolved?.switchToCurrentTarget, false)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }

  // executeBatchResume submits confirmedOriginalTarget: true without cleanRestart: true.
  const resumePayloads: Array<{ items: Array<Record<string, unknown>> }> = []
  const execRes = await executeBatchResume({
    workspace: wsSwitchedLive,
    decision: {
      batchId: BATCH_1,
      confirmedUnknown: false,
      switchToCurrentTarget: false,
      consentedJobs: summary.resumableJobs,
    },
    callResumeBatch: async params => {
      resumePayloads.push(params as unknown as { items: Array<Record<string, unknown>> })
      return { results: [{ id: JOB_1, documentId: DOC_1, ok: true }] }
    },
  })
  assert.deepEqual(execRes.resumed, [JOB_1])
  assert.deepEqual(execRes.skippedChanged, [])
  assert.equal(resumePayloads[0]!.items[0]!.confirmedOriginalTarget, true)
  assert.equal(resumePayloads[0]!.items[0]!.cleanRestart, undefined)

  // 3. When canonical %3B IS the current live route, summary reports 0 mismatches (no forced switch).
  const wsSameLive = { ...wsCanonicalLive, jobs: [pausedLegacyJob] }
  const sameSummary = buildBatchConsentSummary(
    {
      kind: 'resume',
      schemaRevisionId: REV_1,
      strategy: 'CATALOG',
      sourceDocumentIds: [DOC_1],
      batch: {
        batchExtractionId: BATCH_1,
        projectContextId: PROJECT_ID,
        schemaRevisionId: REV_1,
        extractionSchemaId: SCHEMA_ID,
        extractionSchemaName: 'Ledger Template',
        schemaRevisionNumber: 1,
        strategy: 'CATALOG',
        createdAt: '2026-12-16T09:00:00.000Z',
        members: [{ extractionId: JOB_1, sourceDocumentId: DOC_1, sourceRepresentationRevisionId: SRC_REV_1, sourceDocumentName: 'folio-01.pdf', executionStatus: 'PAUSED', reviewed: false, extractedValueCount: 2 }],
      } as never,
    },
    wsSameLive,
  )
  assert.equal(sameSummary.mismatchedCount, 0)
  assert.equal(sameSummary.unrecoverableOriginalCount, 0)
})

test('P4R3-16: editor-scope Codex monitor refreshes ALL Codex connections across tab switches and shared-account sign-out', async () => {
  const dom = await setupJsdom()
  dom.trapFetchAndStorage()
  setDefaultProviderConfigApiForbidden(true)

  const CODEX_A = '55555555-5555-4555-8555-555555555501'
  const CODEX_B = '55555555-5555-4555-8555-555555555502'
  let codexAuthState: 'unauthenticated' | 'pending' | 'authenticated' = 'unauthenticated'
  const probedIds: string[] = []
  const codexRuntimeReady = {
    supported: true,
    state: 'ready' as const,
    installedVersion: '0.1.0',
    latestVersion: '0.1.0',
    partialBytes: 0,
    offer: null,
    operation: null,
  }
  const base = makeBaseLoadPayload()
  const twoCodexLoad = {
    ...base,
    config: {
      ...base.config,
      connections: [
        { id: CODEX_A, name: 'Codex Work', provider: 'codex-cli' as const, baseUrl: null, hasKey: false },
        { id: CODEX_B, name: 'Codex Lab', provider: 'codex-cli' as const, baseUrl: null, hasKey: false },
      ],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
    },
    keyStates: {},
    codexRuntime: codexRuntimeReady,
  }

  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'providerConfigLoad') return twoCodexLoad as unknown as T
    if (method === 'providerConfigProbe') {
      const conn = (params as { connection: ModelConnection }).connection
      probedIds.push(conn.id)
      if (codexAuthState === 'authenticated') {
        return {
          checkedAt: '2026-12-18T12:00:00Z',
          status: 'connected',
          message: 'Connected',
          catalog: [{ id: 'gpt-5.3-codex', label: 'gpt-5.3-codex' }],
        } as unknown as T
      }
      return {
        checkedAt: '2026-12-18T12:00:00Z',
        status: 'authentication_failed',
        message: 'Sign in with Codex.',
        catalog: [],
      } as unknown as T
    }
    if (method === 'codexAuthStatus') return { state: codexAuthState } as unknown as T
    if (method === 'codexLoginStart') {
      codexAuthState = 'pending'
      return { loginId: 'login-r3', authUrl: 'https://auth.openai.com/device' } as unknown as T
    }
    if (method === 'openCodexLoginUrl') return null as T
    if (method === 'codexLogout') {
      codexAuthState = 'unauthenticated'
      return { state: 'unauthenticated' } as unknown as T
    }
    throw new Error(`Unexpected IPC: ${method}`)
  }

  const providerConfigApi = createDesktopProviderConfigApi(invoke, {
    renderCodexRuntime: (_conn, initialRuntime, context) =>
      React.createElement(CodexProviderRuntimePanel, {
        initialRuntime,
        invoke,
        onRefreshModels: context?.onRefreshModels,
        onAuthStateObserved: context?.onAuthStateObserved,
      }),
  })
  const ws = makeWorkspace({ codexRuntime: codexRuntimeReady as never })
  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          {
            value: {
              data: ws,
              work: async () => true,
              busy: '',
              error: '',
              notice: '',
              connect: () => {},
            },
          },
          React.createElement(
            ProviderConfigApiProvider,
            { api: providerConfigApi },
            React.createElement(Connections, { onClose: () => {} }),
          ),
        ),
      )
    })
    await flushTicks(8)
    assert.ok(probedIds.includes(CODEX_A) && probedIds.includes(CODEX_B))

    // Switch to Connections tab and start Codex sign-in.
    const connectionsTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('Connections')) as HTMLButtonElement
    const modelsTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.trim() === 'Models') as HTMLButtonElement
    await act(async () => { connectionsTab.click() })
    await flushTicks(6)
    const signInBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Sign in with Codex')) as HTMLButtonElement
    assert.ok(signInBtn)
    await act(async () => { signInBtn.click() })
    await flushTicks(4)

    // Switch back to Models tab while browser login is still pending (unmounting CodexProviderRuntimePanel!).
    await act(async () => { modelsTab.click() })
    await flushTicks(4)
    probedIds.length = 0

    // Browser auth completes while researcher is on Models tab!
    codexAuthState = 'authenticated'
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1150))
    })
    await flushTicks(8)
    assert.ok(probedIds.includes(CODEX_A), 'Editor-scope monitor must refresh Codex Work while on Models tab')
    assert.ok(probedIds.includes(CODEX_B), 'Editor-scope monitor must refresh Codex Lab too (shared Codex account)')

    // Switch back to Connections tab and sign out on Codex Work -> BOTH Codex Work AND Codex Lab must invalidate & re-probe!
    await act(async () => { connectionsTab.click() })
    await flushTicks(6)
    probedIds.length = 0
    const signOutBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Sign out')) as HTMLButtonElement
    assert.ok(signOutBtn)
    await act(async () => { signOutBtn.click() })
    await flushTicks(6)
    assert.ok(probedIds.includes(CODEX_A), 'Sign out must re-probe Codex Work')
    assert.ok(probedIds.includes(CODEX_B), 'Sign out must re-probe Codex Lab so stale models are never retained')
  } finally {
    await act(async () => { root.unmount() })
    setDefaultProviderConfigApiForbidden(false)
    dom.cleanup()
  }
})

test('P4R4-3, P4R4-7, P4R4-13 & P4R4-15: shared URL canonicalizer preserves %3B, configRevision + modal lock protect Apply, cleanRestart flag set on target switch, and mid-logout tab switch invalidates & refreshes ALL Codex catalogs', async () => {
  // 1. P4R4-7: Renderer and shared provider-url canonicalizer agree byte-for-byte on escaped reserved chars (%3B).
  const tenantUrl = 'https://example.test/tenant%3Bblue/v1'
  assert.equal(normalizeDesktopBaseUrl('openai-compatible', tenantUrl), tenantUrl)
  assert.equal(normalizeDesktopBaseUrl('openai-compatible', 'https://example.test/tenant%3bblue/v1/chat/completions'), tenantUrl)
  assert.equal(desktopBaseUrlIssue('openai-compatible', tenantUrl), null)
  const diff = computeProviderDestinationDiff(
    null,
    {
      connections: [{ id: CONN_OPENAI, name: 'Tenant GW', provider: 'openai-compatible', baseUrl: tenantUrl, hasKey: false }],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    [],
  )
  assert.equal(diff.length, 1)
  assert.equal(diff[0]!.baseUrl, tenantUrl)

  // 2. P4R4-13: Switching connections sets cleanRestart: true on both single-doc resume and resumeBatch, while keeping original target omits it.
  const switchedSingle = buildResumeConsentParams(JOB_1, 0, TARGET_FIELDS, TARGET_ALT)
  assert.equal(switchedSingle.cleanRestart, true)
  const originalSingle = buildResumeConsentParams(JOB_1, 0, undefined)
  assert.equal(originalSingle.cleanRestart, undefined)

  const pausedJob: DesktopJobSummary = {
    id: JOB_1,
    state: 'paused',
    intent: 'PAUSE',
    unknown: 0,
    controlVersion: 3,
    inputs: {
      sourceRevisionId: SRC_REV_1,
      sourceName: 'Study.pdf',
      schemaRevisionId: REV_1,
      target: TARGET_ALT,
    },
    counts: { total: 4, settled: 2, failed: 0 },
  }
  const wsSwitch = makeWorkspace({
    jobs: [pausedJob],
    roles: { extract: TARGET_FIELDS, fields: TARGET_FIELDS },
  })
  const batchSwitchPayloads: Array<{ items: Array<Record<string, unknown>> }> = []
  await executeBatchResume({
    workspace: wsSwitch,
    decision: {
      batchId: BATCH_1,
      confirmedUnknown: false,
      switchToCurrentTarget: true,
      consentedJobs: [
        {
          jobId: JOB_1,
          documentId: DOC_1,
          controlVersion: 3,
          unknownCount: 0,
          target: TARGET_ALT,
          sourceName: 'Study.pdf',
        },
      ],
    },
    callResumeBatch: async params => {
      batchSwitchPayloads.push(params as unknown as { items: Array<Record<string, unknown>> })
      return { results: [{ id: JOB_1, documentId: DOC_1, ok: true }] }
    },
  })
  assert.equal(batchSwitchPayloads[0]!.items[0]!.cleanRestart, true)

  // 3. P4R4-3 (configRevision + modal Escape lock) & P4R4-15 (mid-logout tab switch invalidation + refresh).
  const dom = await setupJsdom()
  dom.trapFetchAndStorage()
  setDefaultProviderConfigApiForbidden(true)
  const CODEX_A = '55555555-5555-4555-8555-555555555511'
  const CODEX_B = '55555555-5555-4555-8555-555555555512'
  let codexAuthState: 'authenticated' | 'unauthenticated' = 'authenticated'
  let logoutGate: { resolve: () => void } | null = null
  let applyGate: { resolve: () => void } | null = null
  const applyPayloads: Array<Record<string, unknown>> = []
  const probedIds: string[] = []
  const codexRuntimeReady = {
    supported: true,
    state: 'ready' as const,
    installedVersion: '0.1.0',
    latestVersion: '0.1.0',
    partialBytes: 0,
    offer: null,
    operation: null,
  }
  const base = makeBaseLoadPayload()
  const loadPayload = {
    ...base,
    configRevision: 7,
    config: {
      ...base.config,
      connections: [
        { id: CODEX_A, name: 'Codex Work', provider: 'codex-cli' as const, baseUrl: null, hasKey: false },
        { id: CODEX_B, name: 'Codex Lab', provider: 'codex-cli' as const, baseUrl: null, hasKey: false },
      ],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
    },
    keyStates: {},
    codexRuntime: codexRuntimeReady,
  }
  const invoke = async <T,>(method: string, params: object = {}): Promise<T> => {
    if (method === 'providerConfigLoad') return loadPayload as unknown as T
    if (method === 'providerConfigProbe') {
      const conn = (params as { connection: ModelConnection }).connection
      probedIds.push(conn.id)
      return (
        codexAuthState === 'authenticated'
          ? { checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected', catalog: [{ id: 'gpt-5.3-codex', label: 'gpt-5.3-codex' }] }
          : { checkedAt: '2026-12-18T12:00:00Z', status: 'authentication_failed', message: 'Not signed in.', catalog: [] }
      ) as unknown as T
    }
    if (method === 'providerConfigApply') {
      applyPayloads.push(params as Record<string, unknown>)
      await new Promise<void>(resolve => { applyGate = { resolve } })
      return { config: (params as { config: ModelConfig }).config, configRevision: 8 } as unknown as T
    }
    if (method === 'codexAuthStatus') return { state: codexAuthState } as unknown as T
    if (method === 'codexLogout') {
      await new Promise<void>(resolve => { logoutGate = { resolve } })
      codexAuthState = 'unauthenticated'
      return { state: 'unauthenticated' } as unknown as T
    }
    throw new Error(`Unexpected IPC: ${method}`)
  }

  const providerConfigApi = createDesktopProviderConfigApi(invoke, {
    renderCodexRuntime: (_conn, initialRuntime, context) =>
      React.createElement(CodexProviderRuntimePanel, {
        initialRuntime,
        invoke,
        onRefreshModels: context?.onRefreshModels,
        onInvalidateModels: context?.onInvalidateModels,
        onAuthStateObserved: context?.onAuthStateObserved,
      }),
  })
  const ws = makeWorkspace({ codexRuntime: codexRuntimeReady as never })
  let dismissedCount = 0

  function ModalHost() {
    const [applying, setApplying] = React.useState(false)
    return React.createElement(
      Session.Provider,
      {
        value: {
          data: ws,
          work: async () => true,
          busy: '',
          error: '',
          notice: '',
          connect: () => {},
        },
      },
      React.createElement(
        ProviderConfigApiProvider,
        { api: providerConfigApi },
        React.createElement(
          ModalDialog,
          {
            ariaLabel: 'Model Configuration',
            dismissible: !applying,
            onDismiss: () => { dismissedCount += 1 },
            className: 'test-modal',
          },
          React.createElement(Connections, {
            onClose: () => { dismissedCount += 1 },
            onBusyChange: setApplying,
          }),
        ),
      ),
    )
  }

  const root = dom.createRoot(dom.container)
  try {
    await act(async () => {
      root.render(React.createElement(ModalHost))
    })
    await flushTicks(8)

    // P4R4-3: Rename Codex Work and click Apply while Apply is held pending -> Escape must NOT dismiss modal, and expectedConfigRevision: 7 is sent!
    const connectionsTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('Connections')) as HTMLButtonElement
    const modelsTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.trim() === 'Models') as HTMLButtonElement
    await act(async () => { connectionsTab.click() })
    await flushTicks(6)
    const nameInput = [...dom.container.querySelectorAll('input')].find(i => i.closest('label')?.textContent?.includes('Name')) as HTMLInputElement
    await act(async () => { setInputValue(nameInput, 'Codex Work Renamed') })
    await flushTicks(3)
    const applyBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
    await act(async () => { applyBtn.click() })
    await flushTicks(4)
    assert.equal(applyPayloads.length, 1)
    assert.equal(applyPayloads[0]!.expectedConfigRevision, 7)

    // Attempt Escape dismissal via native cancel event while Apply is in flight -> blocked!
    const dialogEl = dom.container.querySelector('dialog')!
    await act(async () => {
      dialogEl.dispatchEvent(new dom.win.Event('cancel', { bubbles: true, cancelable: true }))
    })
    assert.equal(dismissedCount, 0, 'Escape must not dismiss Model Configuration modal while Apply is in flight')

    // Finish Apply -> modal unlocks cleanly.
    await act(async () => { applyGate!.resolve() })
    await flushTicks(6)

    // P4R4-15: Click Sign out while codexLogout is pending, IMMEDIATELY switch to Models tab (unmounting CodexProviderRuntimePanel!).
    probedIds.length = 0
    const signOutBtn = [...dom.container.querySelectorAll('button')].find(b => b.textContent?.includes('Sign out')) as HTMLButtonElement
    assert.ok(signOutBtn)
    await act(async () => { signOutBtn.click() })
    await act(async () => { modelsTab.click() })
    await flushTicks(4)

    // Before logout even resolves, Models tab must NOT expose stale gpt-5.3-codex models (catalog invalidated immediately!).
    const changeBtns = [...dom.container.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Change')
    if (changeBtns[0]) {
      await act(async () => { changeBtns[0]!.click() })
      await flushTicks(3)
    }
    assert.doesNotMatch(dom.container.textContent ?? '', /gpt-5\.3-codex/, 'Stale Codex models must be invalidated immediately when logout begins')

    // Now resolve logout while STILL on Models tab -> editor-scope listener must still refresh BOTH Codex connections!
    await act(async () => { logoutGate!.resolve() })
    await flushTicks(8)
    assert.ok(probedIds.includes(CODEX_A), 'Completed logout after tab switch must still re-probe Codex Work')
    assert.ok(probedIds.includes(CODEX_B), 'Completed logout after tab switch must still re-probe Codex Lab')
  } finally {
    await act(async () => { root.unmount() })
    setDefaultProviderConfigApiForbidden(false)
    dom.cleanup()
  }
})

test('P4R8-11: Change inputs, Resume confirmation, Batch consent, and Saved connections distinguish separate named OpenAI accounts on identical model/endpoint', async () => {
  const PERSONAL_ID = 'aaaaaaaa-1111-4111-8111-111111111101'
  const LAB_ID = 'bbbbbbbb-2222-4222-8222-222222222202'
  const DUP_A_ID = 'cccccccc-3333-4333-8333-333333333303'
  const DUP_B_ID = 'dddddddd-4444-4444-8444-444444444404'
  const HISTORICAL_ID = 'eeeeeeee-5555-4555-8555-555555555505'
  const personalTarget: Target = {
    id: PERSONAL_ID,
    provider: 'openai',
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 128000,
    maxTokens: 16384,
    credential: 'remembered',
  }
  const labTarget: Target = {
    id: LAB_ID,
    provider: 'openai',
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 128000,
    maxTokens: 16384,
    credential: 'remembered',
  }
  const ws: DesktopWorkspaceState = {
    projects: [{ id: PROJECT_ID, name: 'Test Project' }],
    projectId: PROJECT_ID,
    projectSources: [{ id: SRC_REV_1, documentId: DOC_1, name: 'folio-01.pdf', pages: 2, ocr: false }],
    sources: [{ id: SRC_REV_1, documentId: DOC_1, name: 'folio-01.pdf', pages: 2, ocr: false }],
    schemas: [],
    extractionSchemas: [],
    jobs: [],
    active: 0,
    connections: [personalTarget, labTarget],
    connectionRecords: [
      { id: PERSONAL_ID, name: 'Personal', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      { id: LAB_ID, name: 'Lab', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
    ],
    routes: { interaction: null, schemaSuggestion: null },
    keyStates: {},
    extractionSettings: {},
    sessionMissing: [],
    preparation: null,
    cuda: null,
    codexRuntime: null,
    modelInventory: [],
    preferences: { ocrModel: 'surya', layoutModel: 'doclayout', useLocalOcr: false },
    roles: { chat: personalTarget, schema: personalTarget, extract: labTarget, fields: labTarget, reasoning: undefined },
    effectiveRoles: { chat: PERSONAL_ID, schema: PERSONAL_ID, extract: LAB_ID },
  }

  // 1. Change inputs model listing distinguishes Personal vs Lab on identical OpenAI gpt-4.1!
  const listing = buildDesktopExtractionModelListing(ws)
  assert.ok(listing)
  const repos = listing.models.map(m => m.repo)
  assert.ok(repos.some(r => r.includes('Personal') && r.includes('gpt-4.1')), `Expected Personal label, got ${JSON.stringify(repos)}`)
  assert.ok(repos.some(r => r.includes('Lab') && r.includes('gpt-4.1')), `Expected Lab label, got ${JSON.stringify(repos)}`)
  assert.notEqual(repos[0], repos[1], 'Separate named accounts MUST produce distinct Change inputs choice labels')

  // 2. Duplicate connection names are disambiguated with short stable IDs (#cccccccc vs #dddddddd).
  const dupListing = buildDesktopExtractionModelListing({
    ...ws,
    connections: [
      { ...personalTarget, id: DUP_A_ID },
      { ...labTarget, id: DUP_B_ID },
    ],
    connectionRecords: [
      { id: DUP_A_ID, name: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      { id: DUP_B_ID, name: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
    ],
    roles: { fields: { ...personalTarget, id: DUP_A_ID } },
  })
  assert.ok(dupListing)
  assert.match(dupListing.models[0]!.repo, /OpenAI \(#cccccccc\)/)
  assert.match(dupListing.models[1]!.repo, /OpenAI \(#dddddddd\)/)

  // 3. Resume confirmation (Consent), BatchConsentDialog, and SavedConnectionsSection / RoleAssignmentsSection show Personal vs Lab (and #eeeeeeee for historical)!
  const dom = await setupJsdom()
  const root = dom.createRoot(dom.container)
  try {
    const pausedJob: DesktopJobSummary = {
      id: JOB_1,
      state: 'paused',
      intent: 'PAUSE',
      controlVersion: 2,
      version: 1,
      total: 1,
      done: 0,
      failed: 0,
      unknown: 0,
      saved: 0,
      reviewed: false,
      inputs: {
        mode: 'single',
        projectId: PROJECT_ID,
        schemaRevisionId: REV_1,
        sourceRevisionId: SRC_REV_1,
        sourceName: 'folio-01.pdf',
        target: personalTarget,
      },
    }
    const send = buildResumeConsentSend(pausedJob, ws.schemas, ws.extractionSchemas)
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          { value: { data: ws, work: async () => true, busy: '', error: '', notice: '', connect: () => {} } },
          React.createElement(Consent, { send, close: () => {}, callResume: async () => {} }),
        ),
      )
    })
    await flushTicks(3)
    assert.match(dom.container.textContent ?? '', /Connection/)
    assert.match(dom.container.textContent ?? '', /Personal/)

    // Switching to live connection (Lab) updates confirmation summary from Personal -> Lab!
    const switchCb = dom.container.querySelector('input[type="checkbox"]') as HTMLInputElement
    assert.ok(switchCb)
    await act(async () => { switchCb.click() })
    await flushTicks(2)
    assert.match(dom.container.textContent ?? '', /Lab/)

    // BatchConsentDialog with mixed Personal vs removed historical connection (#eeeeeeee) shows both clearly!
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          { value: { data: ws, work: async () => true, busy: '', error: '', notice: '', connect: () => {} } },
          React.createElement(BatchConsentDialog, {
            summary: {
              kind: 'resume',
              title: 'Confirm batch resume',
              confirmLabel: 'Resume batch',
              target: personalTarget,
              destinations: [
                { target: personalTarget, count: 1, isCurrent: false, recoverable: true },
                { target: { ...labTarget, id: HISTORICAL_ID }, count: 1, isCurrent: false, recoverable: false },
              ],
              templateLabel: 'Template v1',
              names: ['a.pdf', 'b.pdf'],
              totalUnknown: 0,
              mismatchedCount: 2,
              unrecoverableOriginalCount: 1,
              resumableJobIds: [JOB_1],
              resumableJobs: [],
              batchId: BATCH_1,
            },
            currentTarget: labTarget,
            onResolve: () => {},
          }),
        ),
      )
    })
    await flushTicks(3)
    assert.match(dom.container.textContent ?? '', /Personal/)
    assert.match(dom.container.textContent ?? '', /#eeeeeeee/)

    // SavedConnectionsSection & RoleAssignmentsSection display Personal and Lab names!
    await act(async () => {
      root.render(
        React.createElement(
          Session.Provider,
          { value: { data: ws, work: async () => true, busy: '', error: '', notice: '', connect: () => {} } },
          React.createElement('div', null, React.createElement(RoleAssignmentsSection), React.createElement(SavedConnectionsSection)),
        ),
      )
    })
    await flushTicks(3)
    const headings = [...dom.container.querySelectorAll('h4')].map(h => h.textContent ?? '')
    assert.ok(headings.some(h => h.includes('Personal') && h.includes('gpt-4.1')), `Expected Personal heading, got ${JSON.stringify(headings)}`)
    assert.ok(headings.some(h => h.includes('Lab') && h.includes('gpt-4.1')), `Expected Lab heading, got ${JSON.stringify(headings)}`)
  } finally {
    await act(async () => { root.unmount() })
    dom.cleanup()
  }
})
