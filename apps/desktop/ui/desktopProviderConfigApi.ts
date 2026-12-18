import * as React from 'react'
import { activeSettings, type ExtractionSettings } from 'extraction/extraction-method'
import type { ExtractionModelListing } from '../../studio/shared/extraction.contract'
import {
  apiBaseIssue,
  PROVIDER_KINDS,
  type DeploymentModels,
  type IngestionModelListing,
  type ModelConfig,
  type ModelConnection,
  type ProbeResult,
  type ProviderDescriptor,
  type ProviderKind,
} from '../../studio/shared/modelConfig.contract'
import {
  ModelConfigApiError,
  type ProviderConfigApi,
  type ProviderConfigApplyKey,
  type ProviderConfigExtractionRoutes,
  type ProviderConfigKeyState,
  type ProviderConfigLoadResult,
} from '../../studio/src/providerConfigApi'
import { Button, Pill } from '../../studio/src/ui'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import type { OcrModel } from '../src/models.ts'
import type { DesktopInvoke } from './desktopSchema.ts'
import { makeAbortError } from './desktopChat.ts'
import { call } from './native.ts'
import { errorCodeOf, explainDesktopError, providers as PROVIDER_LABELS } from './session.ts'

const DESKTOP_FIXED_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
}
const DESKTOP_OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434'

export type ClaudeCodeStatusState = 'authenticated' | 'unauthenticated' | 'not_installed' | 'error'

export type DesktopProviderConfigLoadIpc = {
  config: ModelConfig
  providers: ProviderDescriptor[]
  deployment: DeploymentModels
  extractionListing: ExtractionModelListing | null
  ingestionListing: IngestionModelListing | null
  keyStates: Record<string, ProviderConfigKeyState>
  keychainAvailable?: boolean
  ocrModel?: OcrModel | null
  codexRuntime?: CodexRuntimeSnapshot | null
  claudeCodeStatus?: { state: ClaudeCodeStatusState } | null
  extractionRoutes?: ProviderConfigExtractionRoutes
}

export type ProviderDestinationChange = {
  connectionId: string
  name: string
  provider: ProviderKind
  baseUrl: string
  reason: 'new_destination' | 'changed_base_url' | 'new_credential'
}

export type DesktopProviderConfigApiOptions = {
  onMutate?: () => void
  /**
   * Called before `providerConfigApply` transmits or activates any new or re-addressed
   * remote (non-loopback) HTTP destination. Returning `false` cancels Apply cleanly.
   */
  confirmDestinationChanges?: (changes: readonly ProviderDestinationChange[]) => Promise<boolean>
  /** Optional renderer for the Codex CLI runtime & sign-in panel inside ConnectionsTab. */
  renderCodexRuntime?: (
    connection?: ModelConnection,
    codexRuntime?: CodexRuntimeSnapshot | null,
  ) => React.ReactNode
}

export type DesktopProviderConfigApi = ProviderConfigApi & {
  getCachedModelConfig: () => ModelConfig | null
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError()
}

function toProviderConfigError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  if (reason instanceof ModelConfigApiError) return reason
  const code = errorCodeOf(reason)
  return new ModelConfigApiError(400, code || 'provider_config_error', explainDesktopError(reason))
}

function normalizeHttpBase(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.origin}${pathname}`
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

/**
 * Canonicalizes a Desktop connection Base URL matching `apps/desktop/src/connections.ts`
 * so canonically equivalent edits (trailing slash, default port, case in scheme/host) never
 * drop or delete stored credentials.
 */
export function normalizeDesktopBaseUrl(provider: ProviderKind, baseUrl: string | null): string | null {
  if (provider === 'codex-cli' || provider === 'claude-code') return null
  const trimmed = (baseUrl ?? '').trim()
  const fixed = DESKTOP_FIXED_BASE_URLS[provider]
  if (fixed) {
    if (!trimmed) return fixed
    return normalizeHttpBase(trimmed) === fixed ? fixed : normalizeHttpBase(trimmed)
  }
  if (provider === 'ollama' && !trimmed) {
    return DESKTOP_OLLAMA_DEFAULT_BASE_URL
  }
  return trimmed ? normalizeHttpBase(trimmed) : ''
}

/** True when `url` points strictly to local loopback (`localhost`, `127.0.0.0/8`, `[::1]`). */
export function isLoopbackHttpUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '[::1]' || host === '::1' || /^127(?:\.\d+){3}$/.test(host)
  } catch {
    return false
  }
}

/**
 * Desktop Base URL validation matching `apps/desktop/src/connections.ts`:
 * - `openai`, `anthropic`, and `google` enforce their fixed official HTTPS endpoints;
 * - `codex-cli` and `claude-code` are local CLI providers (`baseUrl: null`);
 * - `ollama`, `openai-compatible`, and `vllm` accept valid HTTP(S) URLs without userinfo/query/fragment/auth paths.
 */
export function desktopBaseUrlIssue(provider: ProviderKind, baseUrl: string): string | null {
  if (provider === 'codex-cli' || provider === 'claude-code') return null
  const fixed = DESKTOP_FIXED_BASE_URLS[provider]
  if (fixed) {
    const trimmed = baseUrl.trim()
    if (!trimmed || trimmed === fixed || trimmed === `${fixed}/`) return null
    return `${PROVIDER_LABELS[provider]} uses the official API endpoint (${fixed}). Use OpenAI-compatible for custom gateways.`
  }
  const effective = provider === 'ollama' && !baseUrl.trim() ? DESKTOP_OLLAMA_DEFAULT_BASE_URL : baseUrl
  if (!effective.trim()) return 'Enter a Base URL.'
  const baseErr = apiBaseIssue(effective)
  if (baseErr) return baseErr
  if (/[\s\p{Cc}\\?#@%]/u.test(effective)) {
    return 'Base URL must not contain spaces, control characters, query strings, fragments, or embedded credentials.'
  }
  try {
    const parsed = new URL(effective)
    if (parsed.port === '0') return 'Base URL port must be valid.'
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    if (host === 'auth.openai.com') return 'Auth URLs cannot be used as model endpoints.'
  } catch {
    return 'API base must be an absolute HTTP or HTTPS URL.'
  }
  return null
}

/**
 * Desktop Article capability gate matching `apps/desktop/src/engine.ts` and `reader.py`:
 * only the `source_spans` reader regime is supported for Article extraction on Desktop,
 * while `grounding_overflow` (`Check in windows` / `Leave unchecked`) and all Catalog controls remain active.
 */
export function desktopArticleIssue(settings: ExtractionSettings): string | null {
  if (!settings.article) return null
  if (settings.article.reading === 'source_batch') {
    return 'Desktop supports the source-spans reader only.'
  }
  const active = activeSettings(settings, 'ARTICLE')
  return 'article' in active && active.article.reading === 'source_spans'
    ? null
    : 'Desktop supports the source-spans reader only.'
}

/**
 * Controls automatic probing on Desktop (`docs/product-contract.md`):
 * - CLI providers (`codex-cli`, `claude-code`), local loopback HTTP (`ollama` / localhost),
 *   and already-saved connections at their saved `baseUrl` may probe automatically;
 * - New or re-addressed remote HTTP endpoints wait for the researcher's explicit "Check connection" click.
 */
export function shouldAutoProbeDesktopConnection(
  connection: Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>,
  savedBaseUrls: ReadonlyMap<string, { provider: ProviderKind; baseUrl: string | null }>,
): boolean {
  if (connection.provider === 'codex-cli' || connection.provider === 'claude-code') return true
  const effectiveBase =
    connection.provider === 'ollama' && (!connection.baseUrl || !connection.baseUrl.trim())
      ? DESKTOP_OLLAMA_DEFAULT_BASE_URL
      : (connection.baseUrl ?? '')
  if (isLoopbackHttpUrl(effectiveBase)) return true
  const saved = savedBaseUrls.get(connection.id)
  if (!saved || saved.provider !== connection.provider) return false
  if (!saved.baseUrl) return false
  return normalizeHttpBase(saved.baseUrl) === normalizeHttpBase(effectiveBase)
}

/**
 * Computes any new or re-addressed remote (non-loopback) HTTP destinations in an Apply payload
 * so Desktop presents explicit destination consent before activating or transmitting credentials
 * to a new remote host. Renames, local loopback Ollama, and non-destination changes return `[]`.
 */
export function computeProviderDestinationDiff(
  previous: ModelConfig | null,
  next: ModelConfig,
  keys: readonly ProviderConfigApplyKey[],
): ProviderDestinationChange[] {
  const prevById = new Map((previous?.connections ?? []).map(c => [c.id, c]))
  const keyedIds = new Set(keys.map(k => k.connectionId))
  const changes: ProviderDestinationChange[] = []
  for (const conn of next.connections) {
    if (conn.provider === 'codex-cli' || conn.provider === 'claude-code') continue
    const effectiveBase =
      conn.provider === 'ollama' && (!conn.baseUrl || !conn.baseUrl.trim())
        ? DESKTOP_OLLAMA_DEFAULT_BASE_URL
        : (conn.baseUrl ?? DESKTOP_FIXED_BASE_URLS[conn.provider] ?? '')
    if (!effectiveBase || isLoopbackHttpUrl(effectiveBase)) continue
    const before = prevById.get(conn.id)
    if (!before) {
      changes.push({
        connectionId: conn.id,
        name: conn.name.trim() || PROVIDER_LABELS[conn.provider],
        provider: conn.provider,
        baseUrl: normalizeHttpBase(effectiveBase),
        reason: 'new_destination',
      })
      continue
    }
    const prevBase =
      before.provider === 'ollama' && (!before.baseUrl || !before.baseUrl.trim())
        ? DESKTOP_OLLAMA_DEFAULT_BASE_URL
        : (before.baseUrl ?? DESKTOP_FIXED_BASE_URLS[before.provider] ?? '')
    if (normalizeHttpBase(prevBase) !== normalizeHttpBase(effectiveBase) || before.provider !== conn.provider) {
      changes.push({
        connectionId: conn.id,
        name: conn.name.trim() || PROVIDER_LABELS[conn.provider],
        provider: conn.provider,
        baseUrl: normalizeHttpBase(effectiveBase),
        reason: 'changed_base_url',
      })
      continue
    }
    if (keyedIds.has(conn.id)) {
      changes.push({
        connectionId: conn.id,
        name: conn.name.trim() || PROVIDER_LABELS[conn.provider],
        provider: conn.provider,
        baseUrl: normalizeHttpBase(effectiveBase),
        reason: 'new_credential',
      })
    }
  }
  return changes
}

/** Formats opaque Desktop extraction model keys (`<uuid>:<modelId>` or hashed keys) into friendly labels. */
export function formatDesktopExtractionModelKey(
  key: string | undefined,
  listing: ExtractionModelListing | null,
  connections: readonly ModelConnection[] = [],
  extractionRoutes?: ProviderConfigExtractionRoutes | null,
): string {
  if (!key) return 'Not configured'
  const listed = listing?.models.find(model => model.key === key)
  if (listed) return listed.repo
  const direct = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i.exec(key)
  if (direct) {
    const connId = direct[1]!.toLowerCase()
    const modelId = direct[2]!
    const conn = connections.find(item => item.id.toLowerCase() === connId)
    return conn ? `${conn.name.trim() || PROVIDER_LABELS[conn.provider]} · ${modelId}` : modelId
  }
  for (const route of [extractionRoutes?.fields, extractionRoutes?.reasoning]) {
    if (!route) continue
    if (key.startsWith(`${route.connectionId}#`) || key.startsWith(`${route.connectionId}:`)) {
      const conn = connections.find(item => item.id === route.connectionId)
      return conn ? `${conn.name.trim() || PROVIDER_LABELS[conn.provider]} · ${route.modelId}` : route.modelId
    }
  }
  return key
}

/**
 * Live Claude Code CLI authentication status panel rendered inside Studio's `ConnectionsTab`
 * `renderProviderRuntime('claude-code')` slot. Never exposes PII or host file paths.
 */
export function ClaudeCodeRuntimePanel({
  initialState = 'not_installed',
  invoke = call,
}: {
  initialState?: ClaudeCodeStatusState
  invoke?: DesktopInvoke
}) {
  const [status, setStatus] = React.useState<ClaudeCodeStatusState>(initialState)
  const [checking, setChecking] = React.useState(false)

  const refreshStatus = React.useCallback(async () => {
    setChecking(true)
    try {
      const res = await invoke<{ state: ClaudeCodeStatusState }>('claudeAuthStatus', {})
      setStatus(res?.state ?? 'error')
    } catch {
      setStatus('error')
    } finally {
      setChecking(false)
    }
  }, [invoke])

  const badge =
    status === 'authenticated'
      ? { tone: 'success' as const, label: 'Signed in' }
      : status === 'unauthenticated'
        ? { tone: 'neutral' as const, label: 'Not signed in' }
        : status === 'not_installed'
          ? { tone: 'neutral' as const, label: 'Not installed' }
          : { tone: 'danger' as const, label: 'Status error' }

  const guidance =
    status === 'authenticated'
      ? 'Claude Code CLI is installed and signed in on this device. Runs use isolated read-only invocations with no tools.'
      : status === 'unauthenticated'
        ? 'Claude Code CLI is installed but not signed in. Run "claude auth login" in your terminal, then refresh.'
        : status === 'not_installed'
          ? 'Claude Code CLI was not detected on this device. Install Claude Code and run "claude auth login", or choose another provider.'
          : 'Could not check Claude Code CLI status. Make sure Claude Code is installed and try refreshing.'

  return React.createElement(
    'div',
    {
      className: 'rounded-xl border border-line bg-surface-muted/70 p-3 text-[12px] text-ink-muted space-y-2',
      'data-testid': 'desktop-claude-code-runtime',
    },
    React.createElement(
      'div',
      { className: 'flex flex-wrap items-center justify-between gap-2' },
      React.createElement(
        'div',
        { className: 'flex items-center gap-2' },
        React.createElement('strong', { className: 'text-ink' }, 'Claude Code CLI'),
        React.createElement(Pill, { tone: badge.tone }, badge.label),
      ),
      React.createElement(
        Button,
        {
          type: 'button',
          size: 'sm',
          variant: 'secondary',
          disabled: checking,
          onClick: () => void refreshStatus(),
        },
        checking ? 'Checking…' : 'Refresh status',
      ),
    ),
    React.createElement('p', { className: 'm-0 leading-snug' }, guidance),
  )
}

/**
 * Implements Studio's `ProviderConfigApi` over Desktop's v7 SQLite sidecar IPCs:
 * `providerConfigLoad`, `providerConfigProbe`, `providerConfigApply`, and `claudeAuthStatus`.
 * Zero HTTP calls, zero `localStorage`, and explicit consent before activating new/changed remote hosts.
 */
export function createDesktopProviderConfigApi(
  invoke: DesktopInvoke = call,
  options?: DesktopProviderConfigApiOptions,
): DesktopProviderConfigApi {
  const savedListeners = new Set<(config: ModelConfig) => void>()
  let cachedConfig: ModelConfig | null = null
  let cachedExtractionRoutes: ProviderConfigExtractionRoutes | null = null
  let cachedClaudeStatus: ClaudeCodeStatusState = 'not_installed'
  let cachedCodexRuntime: CodexRuntimeSnapshot | null = null
  const savedBaseUrls = new Map<string, { provider: ProviderKind; baseUrl: string | null }>()

  const syncSnapshot = (config: ModelConfig, extractionRoutes?: ProviderConfigExtractionRoutes | null) => {
    cachedConfig = config
    if (extractionRoutes !== undefined) cachedExtractionRoutes = extractionRoutes
    savedBaseUrls.clear()
    for (const conn of config.connections) {
      savedBaseUrls.set(conn.id, { provider: conn.provider, baseUrl: conn.baseUrl })
    }
  }

  const notifySaved = (config: ModelConfig) => {
    for (const listener of savedListeners) {
      listener(config)
    }
  }

  return {
    scopeId: () => 'desktop-local',

    getCachedModelConfig: () => cachedConfig,

    capabilities: {
      providers: PROVIDER_KINDS,
      keyPersistence: 'keychain',
      allowCliConnections: true,
      extractionRouteMode: 'connections',
      baseUrlIssue: desktopBaseUrlIssue,
      normalizeBaseUrl: normalizeDesktopBaseUrl,
      articleIssue: desktopArticleIssue,
      shouldAutoProbe: connection => shouldAutoProbeDesktopConnection(connection, savedBaseUrls),
      ingestionSourceCopy:
        'Choose the local OCR engine and layout detector on this device. Applies to new imports and reprocessing.',
      extractionModelCopy: {
        source: 'Choose models from your configured connections for field values and reasoning.',
        group: 'Configured extraction models',
        empty: 'No extraction model is configured yet. Add a connection in the Connections tab first.',
        hint: 'Field values and reasoning can run on separate models, or reasoning can follow field values.',
        defaultLabel: 'Not configured',
        reasoningFollowsFields: true,
        labelForKey: (key, listing, context) =>
          formatDesktopExtractionModelKey(
            key,
            listing,
            context?.connections ?? cachedConfig?.connections ?? [],
            cachedExtractionRoutes,
          ),
      },
      renderProviderRuntime: (provider, connection) => {
        if (provider === 'codex-cli') {
          return options?.renderCodexRuntime?.(connection, cachedCodexRuntime) ?? null
        }
        if (provider === 'claude-code') {
          return React.createElement(ClaudeCodeRuntimePanel, {
            key: `claude-${cachedClaudeStatus}`,
            initialState: cachedClaudeStatus,
            invoke,
          })
        }
        return null
      },
    },

    async load(signal): Promise<ProviderConfigLoadResult> {
      checkAborted(signal)
      try {
        const res = await invoke<DesktopProviderConfigLoadIpc>('providerConfigLoad', {})
        checkAborted(signal)
        cachedClaudeStatus = res.claudeCodeStatus?.state ?? 'not_installed'
        cachedCodexRuntime = res.codexRuntime ?? null
        syncSnapshot(res.config, res.extractionRoutes ?? null)
        return {
          config: res.config,
          providers: res.providers,
          deployment: res.deployment ?? { connections: [], defaultRoute: null },
          extractionListing: res.extractionListing ?? null,
          ingestionListing: res.ingestionListing ?? null,
          keyStates: res.keyStates ?? {},
          ...(res.keychainAvailable !== undefined ? { keychainAvailable: res.keychainAvailable } : {}),
          ocrModel: res.ocrModel ?? null,
          extractionRoutes: res.extractionRoutes,
        }
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toProviderConfigError(reason)
      }
    },

    async probe(input, signal): Promise<ProbeResult> {
      checkAborted(signal)
      const urlIssue = desktopBaseUrlIssue(input.connection.provider, input.connection.baseUrl ?? '')
      if (urlIssue) {
        throw new ModelConfigApiError(400, 'invalid_connection', urlIssue)
      }
      try {
        const result = await invoke<ProbeResult>('providerConfigProbe', {
          connection: input.connection,
          ...(input.typedKey !== undefined && input.typedKey !== '' ? { typedKey: input.typedKey } : {}),
          ...(input.useStoredKey === true ? { useStoredKey: true } : {}),
        })
        checkAborted(signal)
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toProviderConfigError(reason)
      }
    },

    async apply(input, signal): Promise<ModelConfig> {
      checkAborted(signal)
      const diff = computeProviderDestinationDiff(cachedConfig, input.config, input.keys)
      if (diff.length > 0 && options?.confirmDestinationChanges) {
        const confirmed = await options.confirmDestinationChanges(diff)
        checkAborted(signal)
        if (!confirmed) {
          throw new ModelConfigApiError(400, 'cancelled', 'Cancelled before applying remote destination changes.')
        }
      }
      try {
        const committed = await invoke<ModelConfig>('providerConfigApply', {
          config: input.config,
          keys: input.keys,
          removedKeys: input.removedKeys,
          ...(input.ocrModel ? { ocrModel: input.ocrModel } : {}),
          ...(input.extractionRoutes ? { extractionRoutes: input.extractionRoutes } : {}),
        })
        checkAborted(signal)
        syncSnapshot(committed, input.extractionRoutes ?? null)
        notifySaved(committed)
        options?.onMutate?.()
        return committed
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toProviderConfigError(reason)
      }
    },

    subscribeSaved(listener) {
      savedListeners.add(listener)
      return () => {
        savedListeners.delete(listener)
      }
    },
  }
}
