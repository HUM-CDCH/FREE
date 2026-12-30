// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sourceBatchReading, type ExtractionSettings } from 'extraction/extraction-method'
import type { ExtractionModelListing } from '../shared/extraction.contract'
import {
  DEPLOYMENT_CONNECTION_IDS,
  type ModelConfig,
  type ModelConnection,
  type ProbeResult,
  type ProviderDescriptor,
} from '../shared/modelConfig.contract'
import { DESKTOP_HTTP_FORBIDDEN_ERROR } from './durableApi'
import {
  clearModelKeys,
  modelKeyFor,
  modelKeyStorageSlot,
  removeModelKey,
  retainModelKeys,
  saveModelKey,
  storedModelKeys,
} from './modelKeys/modelKeyStore'
import ProviderConfigPage from './providerConfig/ProviderConfigPage'
import {
  getModelConfig,
  onModelConfigSaved,
  probeModelConnection,
  putModelConfig,
} from './providerConfig/providerConfig.data'
import {
  createDefaultHttpProviderConfigApi,
  defaultHttpProviderConfigApi,
  getDefaultProviderConfigApi,
  setDefaultProviderConfigApiForbidden,
  type ProviderConfigApi,
  type ProviderConfigApplyInput,
  type ProviderConfigProbeInput,
} from './providerConfigApi'
import { ProviderConfigApiProvider } from './ProviderConfigApiProvider'

const OPENAI_ID = '22222222-2222-4222-8222-222222222222'
const COMPAT_ID = '33333333-3333-4333-8333-333333333333'
const OPENAI_BASE = 'https://api.openai.com/v1'
const COMPAT_BASE = 'https://gateway.example.test/v1'

const PROVIDERS: ProviderDescriptor[] = [
  { kind: 'ollama', label: 'Ollama', transport: 'http', defaultBaseUrl: 'http://127.0.0.1:11434', authentication: 'optional', supportsNuextract: false },
  { kind: 'openai', label: 'OpenAI', transport: 'http', defaultBaseUrl: OPENAI_BASE, authentication: 'managed', supportsNuextract: false },
  { kind: 'anthropic', label: 'Anthropic', transport: 'http', defaultBaseUrl: 'https://api.anthropic.com/v1', authentication: 'managed', supportsNuextract: false },
  { kind: 'google', label: 'Google', transport: 'http', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', authentication: 'managed', supportsNuextract: false },
  { kind: 'codex-cli', label: 'Codex CLI', transport: 'cli', defaultBaseUrl: null, authentication: 'external', supportsNuextract: false },
  { kind: 'claude-code', label: 'Claude Code', transport: 'cli', defaultBaseUrl: null, authentication: 'external', supportsNuextract: false },
  { kind: 'openai-compatible', label: 'OpenAI-compatible', transport: 'http', defaultBaseUrl: null, authentication: 'optional', supportsNuextract: false },
  { kind: 'vllm', label: 'vLLM', transport: 'http', defaultBaseUrl: null, authentication: 'optional', supportsNuextract: true },
]

const CODEX_CONN: ModelConnection = {
  id: DEPLOYMENT_CONNECTION_IDS.codexCli,
  name: 'Codex CLI',
  provider: 'codex-cli',
  baseUrl: null,
  hasKey: false,
}

const OPENAI_CONN: ModelConnection = {
  id: OPENAI_ID,
  name: 'Lab OpenAI',
  provider: 'openai',
  baseUrl: OPENAI_BASE,
  hasKey: true,
}

const COMPAT_CONN: ModelConnection = {
  id: COMPAT_ID,
  name: 'Custom Gateway',
  provider: 'openai-compatible',
  baseUrl: COMPAT_BASE,
  hasKey: true,
}

const EXTRACTION_LISTING: ExtractionModelListing = {
  defaults: { fields: 'desktop:openai:gpt-5-mini', reasoning: 'desktop:openai:gpt-5' },
  models: [
    { key: 'desktop:openai:gpt-5-mini', repo: 'OpenAI · gpt-5-mini', roles: ['fields', 'reasoning'], reachable: true, serving: true },
    { key: 'desktop:openai:gpt-5', repo: 'OpenAI · gpt-5', roles: ['fields', 'reasoning'], reachable: true, serving: true },
  ],
}

const INGESTION_LISTING = {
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
}

const desktopArticleIssue = (settings: ExtractionSettings): string | null => {
  if (!settings.article) return null
  return sourceBatchReading(settings.article) === 'source_spans'
    ? null
    : 'Desktop supports the source-spans reader only.'
}

const desktopBaseUrlIssue = (provider: string, baseUrl: string): string | null => {
  if (provider === 'openai' && baseUrl !== OPENAI_BASE) {
    return 'OpenAI uses the official API endpoint. Use OpenAI-compatible for custom gateways.'
  }
  return null
}

afterEach(() => {
  cleanup()
  setDefaultProviderConfigApiForbidden(false)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ProviderConfigApi fail-closed seam', () => {
  it('fails closed on every default HTTP & localStorage helper when forbidden, with zero fetch or localStorage access', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('unexpected_fetch')
    })
    vi.stubGlobal('fetch', fetchSpy)

    let localStorageAccessed = false
    const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        localStorageAccessed = true
        throw new Error('unexpected_localStorage')
      },
    })

    setDefaultProviderConfigApiForbidden(true)
    try {
      expect(() => getDefaultProviderConfigApi()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => createDefaultHttpProviderConfigApi('acct-1')).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => defaultHttpProviderConfigApi.scopeId()).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(defaultHttpProviderConfigApi.load()).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(defaultHttpProviderConfigApi.readExtractionListing!()).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(defaultHttpProviderConfigApi.readIngestionListing!()).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(defaultHttpProviderConfigApi.probe({ connection: OPENAI_CONN })).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(
        defaultHttpProviderConfigApi.apply({
          config: {
            connections: [],
            routes: { schemaSuggestion: null, interaction: null },
            extractionModels: {},
            ingestionModels: {},
            extractionSettings: {},
          },
          keys: [],
          removedKeys: [],
        }),
      ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => defaultHttpProviderConfigApi.subscribeSaved?.(() => {})).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

      // Sealed direct transport & modelKeyStore helpers
      await expect(getModelConfig()).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(
        putModelConfig({
          connections: [],
          routes: { schemaSuggestion: null, interaction: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        }),
      ).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      await expect(probeModelConnection(OPENAI_CONN)).rejects.toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => onModelConfigSaved(() => {})).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

      expect(() => storedModelKeys('acct-1')).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => modelKeyFor('acct-1', OPENAI_CONN)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => saveModelKey('acct-1', OPENAI_CONN, 'sk-test')).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => removeModelKey('acct-1', OPENAI_ID)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => retainModelKeys('acct-1', [OPENAI_CONN])).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      expect(() => clearModelKeys('acct-1')).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)

      // Mounting ProviderConfigPage without ProviderConfigApiProvider fails closed immediately
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      expect(() => render(<ProviderConfigPage onClose={() => {}} />)).toThrow(DESKTOP_HTTP_FORBIDDEN_ERROR)
      consoleError.mockRestore()

      expect(fetchSpy).not.toHaveBeenCalled()
      expect(localStorageAccessed).toBe(false)
    } finally {
      if (originalStorage) Object.defineProperty(window, 'localStorage', originalStorage)
    }
  })

  it('mounts ProviderConfigPage across Models, Connections, Advanced, and AdvancedGuide with zero fetch or localStorage access', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('unexpected_fetch')
    })
    vi.stubGlobal('fetch', fetchSpy)

    let localStorageAccessed = false
    const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        localStorageAccessed = true
        throw new Error('unexpected_localStorage')
      },
    })

    const probesSeen: ProviderConfigProbeInput[] = []
    const appliesSeen: ProviderConfigApplyInput[] = []

    const initialConfig: ModelConfig = {
      connections: [OPENAI_CONN, COMPAT_CONN],
      routes: { schemaSuggestion: null, interaction: null },
      extractionModels: { fields: 'desktop:openai:gpt-5-mini', reasoning: 'desktop:openai:gpt-5' },
      ingestionModels: { ocr: 'surya' },
      extractionSettings: {},
    }

    const mockApi: ProviderConfigApi = {
      scopeId: () => 'desktop-profile',
      capabilities: {
        keyPersistence: 'keychain',
        articleIssue: desktopArticleIssue,
        baseUrlIssue: desktopBaseUrlIssue,
        ingestionSourceCopy: 'Choose the local OCR engine and layout detector.',
        extractionModelCopy: {
          source: 'Choose models from your configured connections.',
          group: 'Configured extraction models',
          empty: 'Choose a connection to configure extraction models.',
          hint: 'Field values and reasoning can run on separate models.',
          defaultLabel: 'Not configured',
          labelForKey: (key, listing) =>
            key ? (listing?.models.find((m) => m.key === key)?.repo ?? key) : 'Not configured',
        },
        renderProviderRuntime: (provider) =>
          provider === 'codex-cli' ? <div data-testid="desktop-codex-runtime">Codex CLI runtime ready</div> : null,
      },
      async load() {
        return {
          config: initialConfig,
          providers: PROVIDERS,
          deployment: { connections: [CODEX_CONN], defaultRoute: null },
          extractionListing: EXTRACTION_LISTING,
          ingestionListing: INGESTION_LISTING,
          keyStates: {
            [OPENAI_ID]: { hasKey: true, credential: 'remembered', provider: 'openai', baseUrl: OPENAI_BASE },
            [COMPAT_ID]: { hasKey: true, credential: 'session', provider: 'openai-compatible', baseUrl: COMPAT_BASE },
          },
          ocrModel: 'surya',
        }
      },
      async probe(input): Promise<ProbeResult> {
        probesSeen.push(input)
        return {
          checkedAt: '2026-12-18T10:00:00.000Z',
          status: 'connected',
          message: 'Connected.',
          catalog: [{ id: 'gpt-5-mini', label: 'gpt-5-mini' }],
        }
      },
      async apply(input) {
        appliesSeen.push(input)
        return input.config
      },
    }

    setDefaultProviderConfigApiForbidden(true)
    try {
      render(
        <ProviderConfigApiProvider api={mockApi}>
          <ProviderConfigPage onClose={() => {}} />
        </ProviderConfigApiProvider>,
      )

      // 1. Models tab loads with zero fetch/localStorage; probes used useStoredKey: true (never plaintext keys!)
      await screen.findByText('Reading documents')
      expect(screen.getByText('Choose the local OCR engine and layout detector.')).toBeInTheDocument()
      expect(screen.getByText('Choose models from your configured connections.')).toBeInTheDocument()

      await waitFor(() => {
        const openaiProbe = probesSeen.find((p) => p.connection.id === OPENAI_ID)
        expect(openaiProbe).toBeDefined()
        expect(openaiProbe?.useStoredKey).toBe(true)
        expect(openaiProbe?.typedKey).toBeUndefined()
      })

      // Step 1 OCR selection updates draft & sends ocrModel on Apply
      fireEvent.click(screen.getByRole('button', { name: 'Text recognition' }))
      fireEvent.click(screen.getByRole('option', { name: /Granite Docling v2 2B/ }))
      const applyBtn = screen.getByRole('button', { name: 'Apply' })
      expect(applyBtn).toBeEnabled()
      fireEvent.click(applyBtn)
      await waitFor(() => expect(appliesSeen).toHaveLength(1))
      expect(appliesSeen[0]!.ocrModel).toBe('granite_docling_v2_2b')
      expect(appliesSeen[0]!.config.ingestionModels.ocr).toBe('granite_docling_v2_2b')

      // 2. Connections tab: keychain labels, runtime slot, remember checkbox, fixed-host baseUrlIssue
      fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
      // First connection is deployment Codex CLI -> custom runtime slot renders!
      expect(screen.getByTestId('desktop-codex-runtime')).toHaveTextContent('Codex CLI runtime ready')

      // Select Lab OpenAI -> shows "Key saved in system keychain" (not "in this browser")
      fireEvent.click(screen.getByRole('button', { name: /Lab OpenAI/ }))
      expect(screen.getByText('Key saved in system keychain')).toBeInTheDocument()
      expect(screen.queryByText('Key saved in this browser')).not.toBeInTheDocument()

      // Editing Base URL on fixed-host OpenAI triggers baseUrlIssue and blocks Apply
      const baseUrlInput = screen.getByLabelText('Base URL')
      fireEvent.change(baseUrlInput, { target: { value: 'https://evil.example.test/v1' } })
      expect(screen.getByText(/OpenAI uses the official API endpoint/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()

      // Restore official OpenAI Base URL, replace key with Remember defaulting to unchecked (session-only per product contract)
      fireEvent.change(baseUrlInput, { target: { value: OPENAI_BASE } })
      fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
      const rememberCheckbox = screen.getByRole('checkbox', { name: 'Remember key in OS keychain' })
      expect(rememberCheckbox).not.toBeChecked()
      fireEvent.click(rememberCheckbox)
      expect(rememberCheckbox).toBeChecked()
      fireEvent.click(rememberCheckbox)
      expect(rememberCheckbox).not.toBeChecked()
      fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-session-123456' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(appliesSeen).toHaveLength(2))
      expect(appliesSeen[1]!.keys).toEqual([
        { connectionId: OPENAI_ID, key: 'sk-session-123456', remember: false },
      ])
      await screen.findByText('Key active for this session')

      // 3. Advanced tab + AdvancedGuide: articleIssue disables unsupported choices & starting points, formats opaque keys
      fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }))
      fireEvent.click(screen.getByRole('button', { name: 'Customize' }))

      const selectByLabel = (select: HTMLElement, text: string) => {
        const option = within(select).getByRole('option', { name: text }) as HTMLOptionElement
        fireEvent.change(select, { target: { value: option.value } })
      }

      // Bounded source units and other non-source_spans choices are disabled with Desktop's explanatory reason
      const boundedRadio = screen.getByRole('radio', { name: 'Bounded source units' })
      expect(boundedRadio).toBeDisabled()
      expect(screen.getAllByText('(Desktop supports the source-spans reader only.)').length).toBeGreaterThanOrEqual(1)
      // Large checks (grounding_overflow) remain enabled!
      const settingSelect = screen.getByRole('combobox', { name: 'One-record setting' })
      selectByLabel(settingSelect, 'Evidence: Large checks')
      expect(screen.getByRole('radio', { name: 'Leave unchecked' })).toBeEnabled()
      expect(screen.getByRole('radio', { name: 'Check in windows' })).toBeEnabled()

      // Effective settings formats opaque Desktop extraction model keys via labelForKey
      selectByLabel(settingSelect, 'Effective settings')
      const effectiveSummaryLine = screen.getByText(/field values OpenAI · gpt-5-mini, reasoning OpenAI · gpt-5\./)
      expect(effectiveSummaryLine).toBeInTheDocument()
      expect(effectiveSummaryLine).not.toHaveTextContent(/desktop:openai:/)

      // AdvancedGuide disables unsupported starting point ("Explore spans and template policies")
      fireEvent.click(screen.getByRole('button', { name: 'How this works' }))
      const dialog = screen.getByRole('dialog')
      const guideSectionSelect = within(dialog).getByRole('combobox', { name: 'Guide section' })
      selectByLabel(guideSectionSelect, 'Explore spans and template policies')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Show changes' }))
      expect(within(dialog).getByText('Desktop supports the source-spans reader only.')).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Use these settings' })).toBeDisabled()

      expect(fetchSpy).not.toHaveBeenCalled()
      expect(localStorageAccessed).toBe(false)
    } finally {
      if (originalStorage) Object.defineProperty(window, 'localStorage', originalStorage)
    }
  })

  it('preserves stored keys across canonically equivalent URLs (P4-15), disables keychain opt-in when unavailable, and distinguishes unassigned Assistant and Template from Reasoning (P4-20)', async () => {
    setDefaultProviderConfigApiForbidden(true)
    const appliesSeen: ProviderConfigApplyInput[] = []
    const normalizeUrl = (provider: string, raw: string | null) =>
      provider === 'codex-cli' || provider === 'claude-code' ? null : (raw ?? '').trim().replace(/\/+$/, '')

    const initialConfig: ModelConfig = {
      connections: [
        { id: OPENAI_ID, name: 'OpenAI Primary', provider: 'openai', baseUrl: OPENAI_BASE, hasKey: true },
      ],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: { fields: `${OPENAI_ID}:gpt-5-mini` },
      ingestionModels: { ocr: 'surya', layout: 'heron_101' },
      extractionSettings: {},
    }

    const injectedApi: ProviderConfigApi = {
      scopeId: () => 'desktop-p4-r1',
      capabilities: {
        keyPersistence: 'keychain',
        extractionRouteMode: 'connections',
        normalizeBaseUrl: normalizeUrl,
        extractionModelCopy: {
          reasoningFollowsFields: true,
          defaultLabel: 'Not configured',
          labelForKey: (key, _listing, ctx) => {
            if (!key) return 'Not configured'
            const [id, model] = key.split(':')
            const conn = ctx?.connections?.find((c) => c.id === id)
            return conn ? `${conn.name} · ${model}` : key
          },
        },
      },
      async load() {
        return {
          config: initialConfig,
          providers: PROVIDERS,
          deployment: { connections: [], defaultRoute: null },
          extractionListing: null,
          ingestionListing: {
            defaults: { ocr: 'surya', layout: 'heron_101' },
            models: {
              ocr: [{ key: 'surya', label: 'Surya 2', serving: true }],
              layout: [{ key: 'heron_101', label: 'Heron-101', serving: true }],
            },
          },
          keyStates: {
            [OPENAI_ID]: { hasKey: true, credential: 'remembered', provider: 'openai', baseUrl: OPENAI_BASE },
          },
          keychainAvailable: false,
          extractionRoutes: {
            fields: { connectionId: OPENAI_ID, modelId: 'gpt-5-mini' },
            reasoning: null,
          },
        }
      },
      async probe() {
        return { checkedAt: '2026-12-18T10:00:00Z', status: 'connected', message: 'Connected', catalog: [{ id: 'gpt-5-mini', label: 'gpt-5-mini' }] }
      },
      async apply(input) {
        appliesSeen.push(input)
        return {
          ...input.config,
          connections: input.config.connections.map((c) => ({ ...c, baseUrl: normalizeUrl(c.provider, c.baseUrl) })),
        }
      },
    }

    render(
      <ProviderConfigApiProvider api={injectedApi}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )

    // A configured extraction connection alone cannot authorize sending chat or template requests.
    expect(await screen.findByText('No model is configured yet.')).toBeInTheDocument()
    expect(screen.queryByText(/Template Suggestion follow Field values/i)).not.toBeInTheDocument()
    expect(screen.getAllByText(/OpenAI Primary · gpt-5-mini/).length).toBeGreaterThanOrEqual(1)

    // P4-20 (AdvancedTab): unset reasoning reports following field values, never "Not configured".
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }))
    const settingSelect = screen.getByRole('combobox', { name: 'One-record setting' })
    const effectiveOpt = within(settingSelect).getByRole('option', { name: 'Effective settings' }) as HTMLOptionElement
    fireEvent.change(settingSelect, { target: { value: effectiveOpt.value } })
    expect(screen.getByText(/reasoning follows field values \(OpenAI Primary · gpt-5-mini\)/i)).toBeInTheDocument()

    // P4-15: Appending trailing slash to saved OpenAI URL keeps saved key intact & sends removedKeys: [].
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    expect(screen.getByText('Key saved in system keychain')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: `${OPENAI_BASE}/` } })
    expect(screen.getByText('Key saved in system keychain')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(appliesSeen).toHaveLength(1))
    expect(appliesSeen[0]!.removedKeys).toEqual([])

    // P4-20 (keychainAvailable === false): Remember checkbox is disabled & shows unavailable notice.
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    const rememberCb = screen.getByRole('checkbox', { name: 'Remember key in OS keychain' })
    expect(rememberCb).toBeDisabled()
    expect(rememberCb).not.toBeChecked()
    expect(screen.getByText(/System keychain is unavailable/i)).toBeInTheDocument()
  })

  it('P4R2-6, P4R2-19 & P4R2-21: suppresses auto-probe for typed replacement keys, delegates address removal, refreshes post-Apply & CLI auth, and disambiguates shared-connection routes', async () => {
    setDefaultProviderConfigApiForbidden(true)
    const probesSeen: ProviderConfigProbeInput[] = []
    const appliesSeen: ProviderConfigApplyInput[] = []
    let codexCatalog = [{ id: 'gpt-5-codex', label: 'gpt-5-codex' }]
    let codexAuthComplete: (() => void) | null = null

    const savedUrls = new Map<string, string>([
      [OPENAI_ID, OPENAI_BASE],
      [COMPAT_ID, COMPAT_BASE],
    ])
    const normalizeUrl = (provider: string, raw: string | null) => {
      if (provider === 'codex-cli' || provider === 'claude-code') return null
      const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
      if (provider === 'openai-compatible' || provider === 'vllm') {
        return trimmed.replace(/(?:\/+chat\/completions)+$/i, '')
      }
      return trimmed
    }

    const longFieldsModel = 'org/very-long-fields-model-identifier-exceeding-normal-limits-alpha-0001'
    const longReasoningModel = 'org/very-long-reasoning-model-identifier-exceeding-normal-limits-beta-0002'
    const codexUserConn: ModelConnection = {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Local Codex',
      provider: 'codex-cli',
      baseUrl: null,
      hasKey: false,
    }
    const initialConfig: ModelConfig = {
      connections: [OPENAI_CONN, COMPAT_CONN, codexUserConn],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {
        fields: `${OPENAI_ID}#hash-fields-aaaa`,
        reasoning: `${OPENAI_ID}#hash-reasoning-bbbb`,
      },
      ingestionModels: { ocr: 'surya', layout: 'heron_101' },
      extractionSettings: {},
    }

    const injectedApi: ProviderConfigApi = {
      scopeId: () => 'desktop-p4-r2',
      capabilities: {
        keyPersistence: 'keychain',
        allowCliConnections: true,
        extractionRouteMode: 'connections',
        normalizeBaseUrl: normalizeUrl,
        serverManagesAddressKeyRemoval: true,
        shouldAutoProbe: (conn, ctx) => {
          if (conn.provider === 'codex-cli' || conn.provider === 'claude-code') return true
          if (ctx?.hasTypedKey) return false
          return savedUrls.get(conn.id) === normalizeUrl(conn.provider, conn.baseUrl)
        },
        extractionModelCopy: {
          reasoningFollowsFields: true,
          defaultLabel: 'Not configured',
          labelForKey: (key, _listing, ctx) => {
            const route = ctx?.role ? ctx.extractionRoutes?.[ctx.role] : null
            if (route) {
              const conn = ctx?.connections?.find((c) => c.id === route.connectionId)
              return conn ? `${conn.name} · ${route.modelId}` : route.modelId
            }
            return key ?? 'Not configured'
          },
        },
        renderProviderRuntime: (provider, _conn, ctx) => {
          if (provider !== 'codex-cli') return null
          codexAuthComplete = () => ctx?.onRefreshModels?.()
          return (
            <button
              type="button"
              data-testid="mock-codex-signin"
              onClick={() => {
                codexCatalog = [
                  { id: 'gpt-5-codex', label: 'gpt-5-codex' },
                  { id: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
                ]
                ctx?.onRefreshModels?.()
              }}
            >
              Complete Codex sign-in
            </button>
          )
        },
      },
      async load() {
        return {
          config: initialConfig,
          providers: PROVIDERS,
          deployment: { connections: [], defaultRoute: null },
          extractionListing: null,
          ingestionListing: INGESTION_LISTING,
          keyStates: {
            [OPENAI_ID]: { hasKey: true, credential: 'remembered', provider: 'openai', baseUrl: OPENAI_BASE },
            [COMPAT_ID]: { hasKey: true, credential: 'session', provider: 'openai-compatible', baseUrl: COMPAT_BASE },
          },
          extractionRoutes: {
            fields: { connectionId: OPENAI_ID, modelId: longFieldsModel },
            reasoning: { connectionId: OPENAI_ID, modelId: longReasoningModel },
          },
        }
      },
      async probe(input) {
        probesSeen.push(input)
        return {
          checkedAt: '2026-12-18T11:00:00Z',
          status: 'connected',
          message: 'Connected',
          catalog:
            input.connection.provider === 'codex-cli'
              ? codexCatalog
              : [{ id: 'gpt-5-mini', label: 'gpt-5-mini' }],
        }
      },
      async apply(input) {
        appliesSeen.push(input)
        for (const c of input.config.connections) {
          const norm = normalizeUrl(c.provider, c.baseUrl)
          if (norm) savedUrls.set(c.id, norm)
        }
        return input.config
      },
    }

    render(
      <ProviderConfigApiProvider api={injectedApi}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )

    // Wait for initial probes to complete.
    await screen.findByText('Reading documents')
    await waitFor(() => expect(probesSeen.length).toBeGreaterThanOrEqual(3))

    // P4R2-21 (part 1): Shared-connection hashed keys render exact distinct models in AdvancedTab.
    fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }))
    const settingSelect = screen.getByRole('combobox', { name: 'One-record setting' })
    const effectiveOpt = within(settingSelect).getByRole('option', { name: 'Effective settings' }) as HTMLOptionElement
    fireEvent.change(settingSelect, { target: { value: effectiveOpt.value } })
    const summaryLine = screen.getByText(/Field and reasoning models follow the Models tab:/)
    expect(summaryLine).toHaveTextContent(`field values Lab OpenAI · ${longFieldsModel}`)
    expect(summaryLine).toHaveTextContent(`reasoning Lab OpenAI · ${longReasoningModel}`)

    // P4R2-6: Typing a replacement API key on saved Lab OpenAI must trigger ZERO automatic probes.
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    const probesBeforeTyping = probesSeen.length
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-unconfirmed-replacement-key' } })
    await new Promise((resolve) => setTimeout(resolve, 650))
    expect(probesSeen.length).toBe(probesBeforeTyping)

    // Explicit "Check connection" probes with typedKey.
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }))
    await waitFor(() => expect(probesSeen.length).toBe(probesBeforeTyping + 1))
    expect(probesSeen.at(-1)?.typedKey).toBe('sk-unconfirmed-replacement-key')

    // P4R2-19: Appending /chat/completions to Custom Gateway keeps serverManagesAddressKeyRemoval: true -> removedKeys: [].
    fireEvent.click(screen.getByRole('button', { name: /Custom Gateway/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: `${COMPAT_BASE}/chat/completions` } })
    const probesBeforeApply = probesSeen.length
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(appliesSeen).toHaveLength(1))
    expect(appliesSeen[0]!.removedKeys).toEqual([])
    expect(appliesSeen[0]!.keys).toEqual([
      { connectionId: OPENAI_ID, key: 'sk-unconfirmed-replacement-key', remember: false },
    ])

    // P4R2-21 (part 2): Post-Apply automatically re-probes newly keyed/updated connections with stored key.
    await waitFor(() => {
      const postApply = probesSeen.slice(probesBeforeApply)
      expect(postApply.some((p) => p.connection.id === OPENAI_ID && p.useStoredKey === true)).toBe(true)
    })

    // P4R2-21 (part 3): Codex auth completion calls context.onRefreshModels and refreshes catalog immediately.
    fireEvent.click(screen.getByRole('button', { name: /Local Codex/ }))
    expect(codexAuthComplete).not.toBeNull()
    const probesBeforeCodexSignIn = probesSeen.length
    fireEvent.click(screen.getByTestId('mock-codex-signin'))
    await waitFor(() => expect(probesSeen.length).toBe(probesBeforeCodexSignIn + 1))
    expect(probesSeen.at(-1)?.connection.provider).toBe('codex-cli')
  })

  it('P4R3-18: surfaces browser localStorage persistence failures, retains unsaved key edits, and never hands off stale previous credentials', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000099'
    saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-old-browser-key')

    const handoffBodies: Array<Record<string, unknown>> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: {
              connections: [OPENAI_CONN],
              routes: { interaction: null, schemaSuggestion: null },
              extractionModels: {},
              ingestionModels: {},
              extractionSettings: {},
            },
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        return new Response(String(init?.body ?? '{}'), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const httpApi = createDefaultHttpProviderConfigApi(ACCOUNT)
    render(
      <ProviderConfigApiProvider api={httpApi}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )

    await screen.findByText('Reading documents')
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    expect(screen.getByText('Key saved in this browser')).toBeInTheDocument()

    // Start replacing sk-old-browser-key with sk-new-replacement-key, then simulate QuotaExceededError on Apply.
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-new-replacement-key' } })
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full.', 'QuotaExceededError')
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      // Error banner surfaces storage failure; "Key saved in this browser" is NOT displayed; unsaved replacement key stays in input!
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not store your API key/i)
      expect(screen.queryByText('Key saved in this browser')).not.toBeInTheDocument()
      expect(screen.getByLabelText('API key')).toHaveValue('sk-new-replacement-key')
      // Handoff sends null for OPENAI_ID (never transmitting stale sk-old-browser-key!).
      await waitFor(() => expect(handoffBodies.length).toBeGreaterThanOrEqual(1))
      expect((handoffBodies.at(-1)!.keys as Record<string, unknown>)[OPENAI_ID]).toBeNull()
    } finally {
      setItemSpy.mockRestore()
      localStorage.clear()
    }
  })

  it('P4R4-3, P4R4-8 & P4R4-9: locks modal during Apply with configRevision, advances baseline on partial key save failure so Discard keeps committed routes, and propagates failed browser key removal', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000101'
    saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-old-openai')
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-old-compat')

    const handoffBodies: Array<Record<string, unknown>> = []
    let putDeferred: PromiseWithResolvers<Response> | null = null
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: {
              connections: [OPENAI_CONN, COMPAT_CONN],
              routes: { interaction: { connectionId: OPENAI_ID, modelId: 'gpt-5-mini' }, schemaSuggestion: null },
              extractionModels: {},
              ingestionModels: {},
              extractionSettings: {},
            },
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        if (putDeferred) {
          const pending = putDeferred
          putDeferred = null
          return pending.promise
        }
        return new Response(String(init?.body ?? '{}'), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({
            checkedAt: '2026-12-18T12:00:00Z',
            status: 'connected',
            message: 'Connected.',
            catalog: [{ id: 'gpt-5-mini', label: 'gpt-5-mini' }, { id: 'compat-chat', label: 'compat-chat' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const busyEvents: boolean[] = []
    const httpApi = createDefaultHttpProviderConfigApi(ACCOUNT)
    render(
      <ProviderConfigApiProvider api={httpApi}>
        <ProviderConfigPage onClose={() => {}} onBusyChange={(b) => busyEvents.push(b)} />
      </ProviderConfigApiProvider>,
    )

    await screen.findByText('Reading documents')
    // Rename Lab OpenAI -> Lab OpenAI B (server-persisted config edit) AND replace Custom Gateway key while localStorage.setItem fails!
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Lab OpenAI B' } })
    fireEvent.click(screen.getByRole('button', { name: /Custom Gateway/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-new-compat' } })

    // Hold PUT open briefly to verify onBusyChange(true) & disabled Close button (P4R4-3)
    const pendingPut = Promise.withResolvers<Response>()
    putDeferred = pendingPut
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(busyEvents.at(-1)).toBe(true))
      expect(screen.getByRole('button', { name: 'Close Model Configuration' })).toBeDisabled()

      // Resolve server PUT with the renamed Lab OpenAI B!
      const putCall = fetchSpy.mock.calls.find(
        ([u, init]) => String(u).endsWith('/api/model_config') && init?.method === 'PUT',
      )!
      pendingPut.resolve(
        new Response(String(putCall[1]!.body), { status: 200, headers: { 'content-type': 'application/json' } }),
      )

      // P4R4-9: Alert surfaces browser storage failure; unsaved key stays in input; Discard restores committed baseline ("Lab OpenAI B", NOT obsolete "Lab OpenAI")!
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not store your API key/i)
      await waitFor(() => expect(busyEvents.at(-1)).toBe(false))
      expect(screen.getByLabelText(/API key/)).toHaveValue('sk-new-compat')

      fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
      fireEvent.click(screen.getByRole('button', { name: /Lab OpenAI B/ }))
      expect(screen.getByLabelText('Name')).toHaveValue('Lab OpenAI B')
      expect(screen.getByText('Everything saved')).toBeInTheDocument()
    } finally {
      setItemSpy.mockRestore()
    }

    // P4R4-8: Remove Lab OpenAI B's key while localStorage.setItem silently drops writes (sibling key stays in storage).
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-compat-kept')
    handoffBodies.length = 0
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      // Pending removal stays dirty for retry, and handoff sends null for OPENAI_ID (never resending stale sk-old-openai!).
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
      await waitFor(() => expect(handoffBodies.length).toBeGreaterThanOrEqual(1))
      expect((handoffBodies.at(-1)!.keys as Record<string, unknown>)[OPENAI_ID]).toBeNull()
    } finally {
      noopSet.mockRestore()
      localStorage.clear()
    }
  })

  it('P4R5-12 & P4R5-13: retrying failed managed-key removal submits valid hasKey: true, and failed implicit key removals keep Apply enabled until local deletion succeeds', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000202'
    saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-managed-openai')
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-compat-implicit')

    const putPayloads: ModelConfig[] = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: {
              connections: [OPENAI_CONN, COMPAT_CONN],
              routes: { interaction: null, schemaSuggestion: null },
              extractionModels: {},
              ingestionModels: {},
              extractionSettings: {},
            },
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        const parsed = (JSON.parse(String(init?.body ?? '{}')) as { config: ModelConfig }).config
        putPayloads.push(parsed)
        // Mirror apps/studio/api/_model_config.ts:59-60 strict hosted managed-provider validation!
        const invalidManaged = parsed.connections.find((c) => c.provider === 'openai' && !c.hasKey)
        if (invalidManaged) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'invalid_model_config',
                message: 'A hosted provider always uses a key.',
              },
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ config: parsed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const httpApi = createDefaultHttpProviderConfigApi(ACCOUNT)
    render(
      <ProviderConfigApiProvider api={httpApi}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )

    await screen.findByText('Reading documents')
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    expect(screen.getByText('Key saved in this browser')).toBeInTheDocument()

    // 1. P4R5-12: Remove managed OpenAI key while browser storage silently drops writes.
    const noopSet1 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
      // Key is still physically on disk until retry succeeds.
      expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, OPENAI_ID))).toContain('sk-managed-openai')
    } finally {
      noopSet1.mockRestore()
    }

    // Retry Apply once storage recovers: MUST send valid hasKey: true for managed OpenAI (no 409!) and physically delete key!
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(putPayloads.at(-1)!.connections.find((c) => c.id === OPENAI_ID)?.hasKey).toBe(true)
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, OPENAI_ID))).not.toContain('sk-managed-openai')
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-compat-implicit')

    // 2. P4R5-13 (address change): Change Custom Gateway Base URL (implicit removal) while storage rejects write/remove.
    fireEvent.click(screen.getByRole('button', { name: /Custom Gateway/ }))
    const noopSet2 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    const noopRemove2 = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {})
    try {
      fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://other-gateway.example.test/v1' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.queryByText('Everything saved')).not.toBeInTheDocument()
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
      expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-compat-implicit')
    } finally {
      noopSet2.mockRestore()
      noopRemove2.mockRestore()
    }

    // Retry Apply -> physically replaces old Custom Gateway key with a secret-free tombstone and settles!
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).not.toContain('sk-compat-implicit')
    expect(storedModelKeys(ACCOUNT)).toEqual({})

    // 3. P4R5-13 (connection delete): Save a fresh key on Custom Gateway, then delete the connection while storage rejects writes.
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-compat-before-delete' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-compat-before-delete')

    const noopSet3 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    const noopRemove3 = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {})
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Delete connection' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.queryByText('Everything saved')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
      expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-compat-before-delete')
    } finally {
      noopSet3.mockRestore()
      noopRemove3.mockRestore()
    }

    // Retry Apply -> physically clears the removed connection's key from localStorage!
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).not.toContain('sk-compat-before-delete')
    expect(storedModelKeys(ACCOUNT)).toEqual({})
  })

  it('P4R6-4: closing Configure models after failed key removal reconciles deletion on reopen/apply and prevents resurrection after reload', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000303'
    saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-managed-r6-close')
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-compat-r6-keep')

    let serverConfig: ModelConfig = {
      connections: [OPENAI_CONN, COMPAT_CONN],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const handoffBodies: Array<{ account: string; keys: Record<string, unknown> }> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: serverConfig,
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        const parsed = (JSON.parse(String(init?.body ?? '{}')) as { config: ModelConfig }).config
        serverConfig = parsed
        return new Response(JSON.stringify({ config: parsed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    // 1. Remove managed OpenAI key while browser storage rejects writes -> fails locally & shows retry alert.
    const firstRender = render(
      <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )
    await screen.findByText('Reading documents')
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    const noopSet1 = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      // 2. Close (unmount) Configure models while storage is STILL blocked!
      firstRender.unmount()

      // 3. Reopen Configure models while storage is STILL blocked -> MUST restore pending removal retry & alert!
      const secondRender = render(
        <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
          <ProviderConfigPage onClose={() => {}} />
        </ProviderConfigApiProvider>,
      )
      await screen.findByText('Reading documents')
      expect(screen.getByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()

      // Applying an unrelated rename while storage is STILL blocked MUST NOT report clean persistence!
      fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Lab OpenAI Renamed' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.queryByText('Everything saved')).not.toBeInTheDocument()
      secondRender.unmount()
    } finally {
      noopSet1.mockRestore()
    }

    // 4. Restore storage access, reopen Configure models, apply an unrelated change -> stale key is physically reconciled!
    const thirdRender = render(
      <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )
    await screen.findByText('Reading documents')
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, OPENAI_ID))).not.toContain('sk-managed-r6-close')
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-compat-r6-keep')
    expect(screen.getByText('Everything saved')).toBeInTheDocument()
    thirdRender.unmount()

    // 5. Simulate full Studio reload (fresh module instances, cleared in-memory suppression) -> AuthApplication bootstrap handoff!
    handoffBodies.length = 0
    vi.resetModules()
    const reloadedHandoff = await import('./modelKeys/modelKeyHandoff')
    await reloadedHandoff.sendModelKeys(ACCOUNT)
    expect(handoffBodies).toHaveLength(1)
    expect(handoffBodies[0]!.keys[OPENAI_ID]).toBeUndefined()
    expect((handoffBodies[0]!.keys[COMPAT_ID] as { key: string }).key).toBe('sk-compat-r6-keep')
    localStorage.clear()
  })

  it('P4R6-9: blocked browser storage before opening Configure models still catches implicit address-change & deletion removals and reconciles on recovery', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000404'
    saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-openai-r6-delete')
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-compat-r6-readdr')

    let serverConfig: ModelConfig = {
      connections: [OPENAI_CONN, COMPAT_CONN],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const handoffBodies: Array<{ account: string; keys: Record<string, unknown> }> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: serverConfig,
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        const parsed = (JSON.parse(String(init?.body ?? '{}')) as { config: ModelConfig }).config
        serverConfig = parsed
        return new Response(JSON.stringify({ config: parsed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    // Block window.localStorage BEFORE mounting Configure models (so keyStates initializes empty)!
    const storageSpy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is blocked.', 'SecurityError')
    })
    let view: ReturnType<typeof render> | undefined
    try {
      view = render(
        <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
          <ProviderConfigPage onClose={() => {}} />
        </ProviderConfigApiProvider>,
      )
      await screen.findByText('Reading documents')
      fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))

      // 1. Delete OpenAI AND change Custom Gateway's Base URL while storage is completely inaccessible!
      fireEvent.click(screen.getByRole('button', { name: 'Delete connection' }))
      fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://readdressed.example.test/v1' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

      // MUST surface local deletion failure and keep Apply enabled (NEVER silently succeed)!
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.queryByText('Everything saved')).not.toBeInTheDocument()
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
      await waitFor(() => expect(handoffBodies.length).toBeGreaterThanOrEqual(1))
      expect(handoffBodies.at(-1)!.keys[OPENAI_ID]).toBeNull()
      expect(handoffBodies.at(-1)!.keys[COMPAT_ID]).toBeNull()
    } finally {
      storageSpy.mockRestore()
    }

    // 2. Restore storage access: BEFORE retrying Apply, neither old key may resurface via storedModelKeys!
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, OPENAI_ID))).toContain('sk-openai-r6-delete')
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-compat-r6-readdr')
    expect(storedModelKeys(ACCOUNT)).toEqual({})

    // 3. Retry Apply once storage is restored -> physically replaces BOTH keys with secret-free tombstones and settles!
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, OPENAI_ID))).not.toContain('sk-openai-r6-delete')
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).not.toContain('sk-compat-r6-readdr')
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    view?.unmount()
    localStorage.clear()
  })

  it('P4R7-5: retrying Apply from an open editor after a failed removal never deletes another tab replacement or sends null', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000505'
    saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-old-openai-r7')

    let serverConfig: ModelConfig = {
      connections: [OPENAI_CONN],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const handoffBodies: Array<{ account: string; keys: Record<string, unknown>; revisions?: Record<string, string> }> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: serverConfig,
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        const parsed = (JSON.parse(String(init?.body ?? '{}')) as { config: ModelConfig }).config
        serverConfig = parsed
        return new Response(JSON.stringify({ config: parsed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    // 1. Tab A removes OpenAI key while browser storage rejects writes, and keeps Configure models OPEN!
    const view = render(
      <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )
    await screen.findByText('Reading documents')
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
      await waitFor(() => expect(handoffBodies).toHaveLength(1))
      expect(handoffBodies[0]!.keys[OPENAI_ID]).toBeNull()
    } finally {
      noopSet.mockRestore()
    }

    // 2. Tab B (separate module instance sharing localStorage) saves replacement key for OpenAI & hands it off!
    vi.resetModules()
    const tabBStore = await import('./modelKeys/modelKeyStore')
    const tabBHandoff = await import('./modelKeys/modelKeyHandoff')
    expect(tabBStore.saveModelKey(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE }, 'sk-tab-b-replacement-r7')).toBe(true)
    await tabBHandoff.sendModelKeys(ACCOUNT)
    expect(handoffBodies).toHaveLength(2)
    expect((handoffBodies[1]!.keys[OPENAI_ID] as { key: string }).key).toBe('sk-tab-b-replacement-r7')

    // 3. Tab A retries Apply (or applies an unrelated rename) from its STILL-OPEN editor!
    //    MUST reconcile against Tab A's captured revision, preserve Tab B's replacement, and NEVER send X: null!
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Lab OpenAI Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, OPENAI_ID))).toContain('sk-tab-b-replacement-r7')
    expect(modelKeyFor(ACCOUNT, { id: OPENAI_ID, provider: 'openai', baseUrl: OPENAI_BASE })).toBe('sk-tab-b-replacement-r7')
    // Wait for follow-up handoff and verify it did NOT send null!
    await waitFor(() => expect(handoffBodies.length).toBeGreaterThanOrEqual(3))
    expect((handoffBodies.at(-1)!.keys[OPENAI_ID] as { key: string }).key).toBe('sk-tab-b-replacement-r7')
    view.unmount()
    localStorage.clear()
  })

  it('P4R8-3: retrying optional-key removal from an open editor never resubmits stale hasKey:false or deletes Tab B replacement', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000803'
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-compat-old-r8')

    let serverConfig: ModelConfig = {
      connections: [COMPAT_CONN],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const putConfigs: ModelConfig[] = []
    const handoffBodies: Array<{ account: string; keys: Record<string, unknown>; revisions?: Record<string, string> }> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: serverConfig,
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        const parsed = (JSON.parse(String(init?.body ?? '{}')) as { config: ModelConfig }).config
        serverConfig = parsed
        putConfigs.push(parsed)
        return new Response(JSON.stringify({ config: parsed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ accepted: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    // 1. Tab A removes optional-key Custom Gateway while browser deletion fails -> commits hasKey:false & keeps editor OPEN!
    const view = render(
      <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )
    await screen.findByText('Reading documents')
    fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      expect(putConfigs).toHaveLength(1)
      expect(putConfigs[0]!.connections[0]!.hasKey).toBe(false)
      await waitFor(() => expect(handoffBodies).toHaveLength(1))
      expect(handoffBodies[0]!.keys[COMPAT_ID]).toBeNull()
    } finally {
      noopSet.mockRestore()
    }

    // 2. Tab B saves replacement key & commits hasKey:true on server!
    vi.resetModules()
    const tabBStore = await import('./modelKeys/modelKeyStore')
    const tabBHandoff = await import('./modelKeys/modelKeyHandoff')
    serverConfig = {
      ...serverConfig,
      connections: [{ ...COMPAT_CONN, hasKey: true }],
    }
    expect(tabBStore.saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-tab-b-optional-r8')).toBe(true)
    await tabBHandoff.sendModelKeys(ACCOUNT)
    expect(handoffBodies).toHaveLength(2)

    // 3a. Tab A edits an unrelated field (Name) while holding stale hasKey:false -> MUST reject with conflict BEFORE PUT!
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Stale Rename' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed in another tab/i)
    expect(putConfigs).toHaveLength(1)
    expect(serverConfig.connections[0]!.hasKey).toBe(true)
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-tab-b-optional-r8')

    // 3b. Tab A discards its local rename (now retry-only!) and clicks Apply -> MUST skip stale PUT, keep Tab B's key & adopt hasKey:true!
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.getByText('Everything saved')).toBeInTheDocument())
    expect(putConfigs).toHaveLength(1)
    expect(serverConfig.connections[0]!.hasKey).toBe(true)
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, COMPAT_ID))).toContain('sk-tab-b-optional-r8')
    expect(modelKeyFor(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE })).toBe('sk-tab-b-optional-r8')
    // Must NEVER have sent a third X: null handoff!
    expect(handoffBodies).toHaveLength(2)
    view.unmount()
    localStorage.clear()
  })

  it('P4R8-8: unverifiable Apply retry while storage stays inaccessible never re-sends a fresh unversioned null handoff', async () => {
    setDefaultProviderConfigApiForbidden(false)
    localStorage.clear()
    const ACCOUNT = '10000000-0000-4000-8000-000000000808'
    saveModelKey(ACCOUNT, { id: COMPAT_ID, provider: 'openai-compatible', baseUrl: COMPAT_BASE }, 'sk-compat-orig-r8')

    let serverConfig: ModelConfig = {
      connections: [COMPAT_CONN],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const handoffBodies: Array<{ account: string; keys: Record<string, unknown>; revisions?: Record<string, string> }> = []
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/model_config') && method === 'GET') {
        return new Response(
          JSON.stringify({
            config: serverConfig,
            providers: PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/model_config') && method === 'PUT') {
        const parsed = (JSON.parse(String(init?.body ?? '{}')) as { config: ModelConfig }).config
        serverConfig = parsed
        return new Response(JSON.stringify({ config: parsed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/model-keys') && method === 'PUT') {
        handoffBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ accepted: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/model_probe')) {
        return new Response(
          JSON.stringify({ checkedAt: '2026-12-18T12:00:00Z', status: 'connected', message: 'Connected.', catalog: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    // Block storage BEFORE Tab A opens Configure models.
    const storageSpy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage blocked.', 'SecurityError')
    })
    let view: ReturnType<typeof render> | undefined
    try {
      view = render(
        <ProviderConfigApiProvider api={createDefaultHttpProviderConfigApi(ACCOUNT)}>
          <ProviderConfigPage onClose={() => {}} />
        </ProviderConfigApiProvider>,
      )
      await screen.findByText('Reading documents')
      fireEvent.click(screen.getByRole('tab', { name: /Connections/ }))
      fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://new-gateway.example.test/v1' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not remove an API key/i)
      await waitFor(() => expect(handoffBodies).toHaveLength(1))
      expect(handoffBodies[0]!.keys[COMPAT_ID]).toBeNull()

      // Retry Apply while storage is STILL inaccessible -> MUST NOT send a second unversioned X: null!
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled())
      await new Promise((r) => setTimeout(r, 20))
      expect(handoffBodies).toHaveLength(1)
    } finally {
      storageSpy.mockRestore()
      view?.unmount()
      localStorage.clear()
    }
  })
})

describe('Web ProviderConfigApi model listings', () => {
  it('load answers with the configuration alone; each listing is read apart and is null when unavailable', async () => {
    localStorage.clear()
    const fetchSpy = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/model_config') {
        return Promise.resolve(Response.json({
          config: {
            connections: [],
            routes: { interaction: null, schemaSuggestion: null },
            extractionModels: {},
            ingestionModels: {},
            extractionSettings: {},
          },
          providers: PROVIDERS,
          deployment: { connections: [], defaultRoute: null },
        }))
      }
      if (url === '/api/extraction-models') return Promise.resolve(Response.json(EXTRACTION_LISTING))
      if (url === '/api/ingestion-models') {
        return Promise.resolve(Response.json({ error: { code: 'ingestion_models_unavailable', message: 'Unavailable.' } }, { status: 503 }))
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchSpy)
    const api = createDefaultHttpProviderConfigApi('acct-listings')

    await expect(api.load()).resolves.toMatchObject({ extractionListing: null, ingestionListing: null })
    expect(fetchSpy.mock.calls.map(([input]) => String(input))).toEqual(['/api/model_config'])

    await expect(api.readIngestionListing!()).resolves.toBeNull()
    await expect(api.readExtractionListing!()).resolves.toEqual(EXTRACTION_LISTING)
  })

  it('M6: swapping ProviderConfigApi while mounted remounts the editor, dropping dirty draft state and ignoring late Apply responses', async () => {
    const applyGate = Promise.withResolvers<ModelConfig>()
    const cfgA: ModelConfig = {
      connections: [
        { id: OPENAI_ID, name: 'Workspace A Connection', provider: 'openai', baseUrl: OPENAI_BASE, hasKey: true },
      ],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const cfgB: ModelConfig = {
      connections: [
        { id: COMPAT_ID, name: 'Workspace B Connection', provider: 'openai-compatible', baseUrl: COMPAT_BASE, hasKey: false },
      ],
      routes: { interaction: null, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    }
    const makeApi = (scope: string, cfg: ModelConfig, applyFn: ProviderConfigApi['apply']): ProviderConfigApi => ({
      scopeId: () => scope,
      load: vi.fn(async () => ({
        config: cfg,
        providers: PROVIDERS,
        deployment: { connections: [], defaultRoute: null },
        keyStates: {},
        extractionListing: null,
        ingestionListing: null,
      })),
      probe: vi.fn(async () => ({ checkedAt: '2026-12-18T00:00:00Z', status: 'connected' as const, message: 'OK', catalog: [] })),
      apply: applyFn,
      subscribeSaved: () => () => {},
    })

    const applyA = vi.fn(() => applyGate.promise)
    const applyB = vi.fn(async ({ config }) => config)
    const apiA = makeApi('scope-a', cfgA, applyA)
    const apiB = makeApi('scope-b', cfgB, applyB)

    const { rerender } = render(
      <ProviderConfigApiProvider api={apiA}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Connections/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: /^Connections/ }))
    const nameInput = await waitFor(() => {
      const input = screen.getByLabelText(/Name/i) as HTMLInputElement
      expect(input.value).toBe('Workspace A Connection')
      return input
    })
    // Dirty draft on API A and start an in-flight Apply.
    fireEvent.change(nameInput, { target: { value: 'Dirty Draft From A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(applyA).toHaveBeenCalledOnce()

    // Swap to API B while API A's Apply is still in flight -> editor remounts cleanly with B's state!
    rerender(
      <ProviderConfigApiProvider api={apiB}>
        <ProviderConfigPage onClose={() => {}} />
      </ProviderConfigApiProvider>,
    )
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Connections/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: /^Connections/ }))
    await waitFor(() => {
      const input = screen.getByLabelText(/Name/i) as HTMLInputElement
      expect(input.value).toBe('Workspace B Connection')
    })
    expect(screen.queryByDisplayValue('Dirty Draft From A')).toBeNull()
    expect(screen.queryByDisplayValue('Workspace A Connection')).toBeNull()

    // Late resolution of API A's Apply must NOT overwrite API B's editor state!
    applyGate.resolve({
      ...cfgA,
      connections: [{ ...cfgA.connections[0]!, name: 'Dirty Draft From A' }],
    })
    await new Promise((r) => setTimeout(r, 20))
    expect((screen.getByLabelText(/Name/i) as HTMLInputElement).value).toBe('Workspace B Connection')
    expect(screen.queryByDisplayValue('Dirty Draft From A')).toBeNull()
    expect(applyB).not.toHaveBeenCalled()
  })
})
