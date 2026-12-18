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
  type ProviderConfigApplyResult,
  type ProviderConfigExtractionRoutes,
  type ProviderConfigKeyState,
  type ProviderConfigLoadResult,
} from '../../studio/src/providerConfigApi'
import { Button, Pill } from '../../studio/src/ui'
import { supportsDesktopArticlePins } from '../src/article-pins.ts'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import type { OcrModel } from '../src/models.ts'
import {
  canonicalizeProviderBaseUrl,
  isLoopbackHttpUrl,
  PROVIDER_FIXED_BASE_URLS,
  PROVIDER_OLLAMA_DEFAULT_BASE_URL,
  stripProviderApiSuffix,
} from '../src/provider-url.ts'
import type { CodexAuthStatus } from '../src/transport.ts'
import type { DesktopInvoke } from './desktopSchema.ts'
import { makeAbortError } from './desktopChat.ts'
import { call } from './native.ts'
import { errorCodeOf, explainDesktopError, providers as PROVIDER_LABELS } from './session.ts'

export { isLoopbackHttpUrl }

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
  configRevision?: number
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
    context?: {
      onRefreshModels?: () => void
      onInvalidateModels?: () => void
      onAuthStateObserved?: (status: CodexAuthStatus) => void
    },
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

/**
 * Canonicalizes a Desktop connection Base URL using the shared `apps/desktop/src/provider-url.ts`
 * canonicalizer so destination confirmation, SQLite persistence, credential binding, and actual
 * HTTP dispatch agree on every byte (including escaped reserved path bytes like `%3B`).
 */
export function normalizeDesktopBaseUrl(provider: ProviderKind, baseUrl: string | null): string | null {
  if (provider === 'codex-cli' || provider === 'claude-code') return null
  const trimmed = (baseUrl ?? '').trim()
  const canon = canonicalizeProviderBaseUrl(provider, trimmed)
  if (canon.ok) return canon.baseUrl
  const fixed = PROVIDER_FIXED_BASE_URLS[provider]
  if (fixed && trimmed) {
    try {
      const parsed = new URL(trimmed)
      const normalized = `${parsed.origin}${stripProviderApiSuffix(provider, parsed.pathname)}`
      if (normalized === fixed) return fixed
      return normalized
    } catch {
      return trimmed.replace(/\/+$/, '')
    }
  }
  return trimmed ? trimmed.replace(/\/+$/, '') : ''
}

/**
 * Desktop Base URL validation backed by the shared `apps/desktop/src/provider-url.ts` canonicalizer:
 * - `openai`, `anthropic`, and `google` enforce their fixed official HTTPS endpoints;
 * - `codex-cli` and `claude-code` are local CLI providers (`baseUrl: null`);
 * - `ollama`, `openai-compatible`, and `vllm` accept valid HTTP(S) URLs without userinfo/query/fragment/auth paths.
 */
export function desktopBaseUrlIssue(provider: ProviderKind, baseUrl: string): string | null {
  if (provider === 'codex-cli' || provider === 'claude-code') return null
  const fixed = PROVIDER_FIXED_BASE_URLS[provider]
  if (fixed) {
    const trimmed = baseUrl.trim()
    if (!trimmed || canonicalizeProviderBaseUrl(provider, trimmed).ok) return null
    return `${PROVIDER_LABELS[provider]} uses the official API endpoint (${fixed}). Use OpenAI-compatible for custom gateways.`
  }
  const effective = provider === 'ollama' && !baseUrl.trim() ? PROVIDER_OLLAMA_DEFAULT_BASE_URL : baseUrl
  if (!effective.trim()) return 'Enter a Base URL.'
  const baseErr = apiBaseIssue(effective)
  if (baseErr) return baseErr
  const canon = canonicalizeProviderBaseUrl(provider, effective)
  if (!canon.ok) {
    if (canon.reason === 'disallowed_auth_host') {
      return 'Auth URLs cannot be used as model endpoints.'
    }
    if (canon.reason === 'invalid_dot_segment') {
      return 'Base URL path must not contain dot segments.'
    }
    if (
      canon.reason === 'disallowed_url_character' ||
      canon.reason === 'disallowed_percent_encoding' ||
      canon.reason === 'disallowed_path_character'
    ) {
      return 'Base URL must not contain spaces, control characters, query strings, fragments, or embedded credentials.'
    }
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
  if (!supportsDesktopArticlePins(settings.article)) {
    return 'Desktop supports the source-spans reader only.'
  }
  const active = activeSettings(settings, 'ARTICLE')
  return 'article' in active && active.article.reading === 'source_spans'
    ? null
    : 'Desktop supports the source-spans reader only.'
}

/**
 * Controls automatic probing on Desktop (`docs/product-contract.md`):
 * - CLI providers (`codex-cli`, `claude-code`) and local loopback HTTP (`ollama` / localhost)
 *   may probe automatically;
 * - Newly typed replacement keys (`options.hasTypedKey`) on any remote (non-loopback) HTTP host
 *   wait for explicit "Check connection" or Apply so unconfirmed keys are never transmitted automatically;
 * - Already-saved remote connections at their canonical saved `baseUrl` using their stored key may probe automatically.
 */
export function shouldAutoProbeDesktopConnection(
  connection: Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>,
  savedBaseUrls: ReadonlyMap<string, { provider: ProviderKind; baseUrl: string | null }>,
  options?: { hasTypedKey?: boolean },
): boolean {
  if (connection.provider === 'codex-cli' || connection.provider === 'claude-code') return true
  const canonicalBase = normalizeDesktopBaseUrl(connection.provider, connection.baseUrl) ?? ''
  if (isLoopbackHttpUrl(canonicalBase)) return true
  if (options?.hasTypedKey) return false
  const saved = savedBaseUrls.get(connection.id)
  if (!saved || saved.provider !== connection.provider) return false
  const canonicalSaved = normalizeDesktopBaseUrl(saved.provider, saved.baseUrl)
  if (!canonicalSaved) return false
  return canonicalSaved === canonicalBase
}

/**
 * Computes any new or re-addressed remote (non-loopback) HTTP destinations in an Apply payload
 * so Desktop presents explicit destination consent before activating or transmitting credentials
 * to a new remote host. Renames, local loopback Ollama, canonically equivalent suffixes, and
 * non-destination changes return `[]`.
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
    const canonicalBase = normalizeDesktopBaseUrl(conn.provider, conn.baseUrl) ?? ''
    if (!canonicalBase || isLoopbackHttpUrl(canonicalBase)) continue
    const before = prevById.get(conn.id)
    if (!before) {
      changes.push({
        connectionId: conn.id,
        name: conn.name.trim() || PROVIDER_LABELS[conn.provider],
        provider: conn.provider,
        baseUrl: canonicalBase,
        reason: 'new_destination',
      })
      continue
    }
    const canonicalPrev = normalizeDesktopBaseUrl(before.provider, before.baseUrl) ?? ''
    if (canonicalPrev !== canonicalBase || before.provider !== conn.provider) {
      changes.push({
        connectionId: conn.id,
        name: conn.name.trim() || PROVIDER_LABELS[conn.provider],
        provider: conn.provider,
        baseUrl: canonicalBase,
        reason: 'changed_base_url',
      })
      continue
    }
    if (keyedIds.has(conn.id)) {
      changes.push({
        connectionId: conn.id,
        name: conn.name.trim() || PROVIDER_LABELS[conn.provider],
        provider: conn.provider,
        baseUrl: canonicalBase,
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
  role?: 'fields' | 'reasoning',
): string {
  const formatRoute = (route: { connectionId: string; modelId: string }) => {
    const conn = connections.find(item => item.id.toLowerCase() === route.connectionId.toLowerCase())
    return conn ? `${conn.name.trim() || PROVIDER_LABELS[conn.provider]} · ${route.modelId}` : route.modelId
  }
  if (role && extractionRoutes) {
    const route = extractionRoutes[role]
    if (route) return formatRoute(route)
    if (!key) return 'Not configured'
  }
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
  const matchingRoutes = [extractionRoutes?.fields, extractionRoutes?.reasoning].filter(
    (route): route is NonNullable<typeof route> =>
      Boolean(route && (key.startsWith(`${route.connectionId}#`) || key.startsWith(`${route.connectionId}:`))),
  )
  const uniqueLabels = new Set(matchingRoutes.map(formatRoute))
  if (uniqueLabels.size === 1) {
    return [...uniqueLabels][0]!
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
  onRefreshModels,
}: {
  initialState?: ClaudeCodeStatusState
  invoke?: DesktopInvoke
  onRefreshModels?: () => void
}) {
  const [status, setStatus] = React.useState<ClaudeCodeStatusState>(initialState)
  const [checking, setChecking] = React.useState(false)

  const refreshStatus = React.useCallback(async () => {
    setChecking(true)
    try {
      const res = await invoke<{ state: ClaudeCodeStatusState }>('claudeAuthStatus', {})
      setStatus(res?.state ?? 'error')
      onRefreshModels?.()
    } catch {
      setStatus('error')
    } finally {
      setChecking(false)
    }
  }, [invoke, onRefreshModels])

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
  const runtimeRefreshListeners = new Set<(provider: ProviderKind, action?: 'refresh' | 'invalidate') => void>()
  let cachedConfig: ModelConfig | null = null
  let cachedConfigRevision: number | undefined
  let cachedExtractionRoutes: ProviderConfigExtractionRoutes | null = null
  let cachedClaudeStatus: ClaudeCodeStatusState = 'not_installed'
  let cachedCodexRuntime: CodexRuntimeSnapshot | null = null
  let lastKnownCodexAuthState: CodexAuthStatus['state'] | null = null
  let codexPollTimer: ReturnType<typeof setTimeout> | undefined
  let codexPollGeneration = 0
  const savedBaseUrls = new Map<string, { provider: ProviderKind; baseUrl: string | null }>()

  const notifyProviderRuntimeRefresh = (provider: ProviderKind, action: 'refresh' | 'invalidate' = 'refresh') => {
    for (const listener of runtimeRefreshListeners) {
      listener(provider, action)
    }
  }

  const stopCodexAuthPoll = () => {
    codexPollGeneration += 1
    if (codexPollTimer !== undefined) {
      clearTimeout(codexPollTimer)
      codexPollTimer = undefined
    }
  }

  const startCodexAuthPoll = () => {
    if (runtimeRefreshListeners.size === 0 || codexPollTimer !== undefined) return
    const generation = ++codexPollGeneration
    const tick = async () => {
      codexPollTimer = undefined
      if (generation !== codexPollGeneration || runtimeRefreshListeners.size === 0) return
      try {
        const next = await invoke<CodexAuthStatus>('codexAuthStatus', {})
        if (generation !== codexPollGeneration || runtimeRefreshListeners.size === 0) return
        observeCodexAuthStatus(next)
      } catch {
        if (generation === codexPollGeneration && runtimeRefreshListeners.size > 0 && lastKnownCodexAuthState === 'pending') {
          codexPollTimer = setTimeout(() => { void tick() }, 1000)
        }
      }
    }
    codexPollTimer = setTimeout(() => { void tick() }, 1000)
  }

  const observeCodexAuthStatus = (status: CodexAuthStatus) => {
    const prev = lastKnownCodexAuthState
    lastKnownCodexAuthState = status.state
    if (status.state === 'pending') {
      startCodexAuthPoll()
    } else {
      stopCodexAuthPoll()
    }
    if (
      prev !== null &&
      prev !== status.state &&
      (status.state === 'authenticated' ||
        prev === 'authenticated' ||
        status.state === 'not_installed' ||
        prev === 'not_installed')
    ) {
      notifyProviderRuntimeRefresh('codex-cli')
    }
  }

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
      serverManagesAddressKeyRemoval: true,
      articleIssue: desktopArticleIssue,
      shouldAutoProbe: (connection, context) =>
        shouldAutoProbeDesktopConnection(connection, savedBaseUrls, context),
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
            context?.extractionRoutes ?? cachedExtractionRoutes,
            context?.role,
          ),
      },
      subscribeProviderRuntimeRefresh: listener => {
        runtimeRefreshListeners.add(listener)
        if (lastKnownCodexAuthState === 'pending') startCodexAuthPoll()
        return () => {
          runtimeRefreshListeners.delete(listener)
          if (runtimeRefreshListeners.size === 0) stopCodexAuthPoll()
        }
      },
      renderProviderRuntime: (provider, connection, context) => {
        if (provider === 'codex-cli') {
          return (
            options?.renderCodexRuntime?.(connection, cachedCodexRuntime, {
              onRefreshModels: () => {
                if (runtimeRefreshListeners.size > 0) notifyProviderRuntimeRefresh('codex-cli', 'refresh')
                else context?.onRefreshModels?.()
              },
              onInvalidateModels: () => {
                notifyProviderRuntimeRefresh('codex-cli', 'invalidate')
              },
              onAuthStateObserved: observeCodexAuthStatus,
            }) ?? null
          )
        }
        if (provider === 'claude-code') {
          return React.createElement(ClaudeCodeRuntimePanel, {
            key: `claude-${cachedClaudeStatus}`,
            initialState: cachedClaudeStatus,
            invoke,
            onRefreshModels: () => {
              if (runtimeRefreshListeners.size > 0) notifyProviderRuntimeRefresh('claude-code', 'refresh')
              else context?.onRefreshModels?.()
            },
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
        cachedConfigRevision = typeof res.configRevision === 'number' ? res.configRevision : undefined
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
          ...(cachedConfigRevision !== undefined ? { configRevision: cachedConfigRevision } : {}),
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
        if (input.connection.provider === 'codex-cli' && lastKnownCodexAuthState === null) {
          lastKnownCodexAuthState =
            result.status === 'connected'
              ? 'authenticated'
              : result.status === 'not_installed'
                ? 'not_installed'
                : 'unauthenticated'
        }
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toProviderConfigError(reason)
      }
    },

    async apply(input, signal): Promise<ProviderConfigApplyResult> {
      checkAborted(signal)
      const diff = computeProviderDestinationDiff(cachedConfig, input.config, input.keys)
      if (diff.length > 0 && options?.confirmDestinationChanges) {
        const confirmed = await options.confirmDestinationChanges(diff)
        checkAborted(signal)
        if (!confirmed) {
          throw new ModelConfigApiError(400, 'cancelled', 'Cancelled before applying remote destination changes.')
        }
      }
      const expectedConfigRevision =
        input.expectedConfigRevision !== undefined ? input.expectedConfigRevision : cachedConfigRevision
      try {
        const raw = await invoke<ModelConfig | { config: ModelConfig; configRevision?: number }>('providerConfigApply', {
          config: input.config,
          keys: input.keys,
          removedKeys: input.removedKeys,
          ...(input.ocrModel ? { ocrModel: input.ocrModel } : {}),
          ...(input.extractionRoutes ? { extractionRoutes: input.extractionRoutes } : {}),
          ...(expectedConfigRevision !== undefined ? { expectedConfigRevision } : {}),
        })
        checkAborted(signal)
        const committed = 'config' in raw ? raw.config : raw
        const nextRevision =
          'configRevision' in raw && typeof raw.configRevision === 'number'
            ? raw.configRevision
            : expectedConfigRevision !== undefined
              ? expectedConfigRevision + 1
              : undefined
        cachedConfigRevision = nextRevision
        syncSnapshot(committed, input.extractionRoutes ?? null)
        notifySaved(committed)
        options?.onMutate?.()
        return nextRevision !== undefined ? { config: committed, configRevision: nextRevision } : committed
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
