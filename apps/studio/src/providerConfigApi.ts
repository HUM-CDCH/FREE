import { createContext, useContext, type ReactNode } from 'react'
import type { ExtractionSettings } from 'extraction/extraction-method'
import type { ExtractionModelListing } from '../shared/extraction.contract'
import type {
  DeploymentModels,
  IngestionModelListing,
  ModelConfig,
  ModelConnection,
  ProbeResult,
  ProviderDescriptor,
  ProviderKind,
  Route,
} from '../shared/modelConfig.contract'
import { sameModelKeyAddress } from '../shared/modelKeys.contract'
import { readExtractionModels, readIngestionModels } from './api'
import { sendModelKeys, sendModelKeysDetailed } from './modelKeys/modelKeyHandoff'
import {
  getPendingKeyRemovals,
  isModelKeySuppressed,
  modelKeyFor,
  reconcilePendingKeyRemovals,
  removeModelKeyLocked,
  retainModelKeys,
  saveModelKeyDetailedLocked,
  storedModelKeys,
} from './modelKeys/modelKeyStore'
import {
  apiErrorText,
  getModelConfig,
  ModelConfigApiError,
  onModelConfigSaved,
  probeModelConnection,
  putModelConfig,
} from './providerConfig/providerConfig.data'
import {
  assertDefaultProviderConfigApiAllowed,
  isDefaultProviderConfigApiForbidden,
  setDefaultProviderConfigApiForbidden,
} from './providerConfigGuard'

export {
  apiErrorText,
  assertDefaultProviderConfigApiAllowed,
  isDefaultProviderConfigApiForbidden,
  ModelConfigApiError,
  setDefaultProviderConfigApiForbidden,
}

export type ProviderConfigKeyState = {
  hasKey: boolean
  credential: 'none' | 'session' | 'remembered'
  /** Optional provider + baseUrl binding so re-addressing a connection never sends a stored key to a new host. */
  provider?: ProviderKind
  baseUrl?: string | null
}

export type ProviderConfigExtractionModelCopy = {
  /** Overrides Step 3 description (default: "Choose among the models this deployment runs."). */
  source?: string
  /** Overrides Step 3 picker group heading (default: "Extraction models this deployment runs"). */
  group?: string
  /** Overrides Step 3 empty/default summary sentence. */
  empty?: string
  /** Optional extra hint shown inside Step 3. */
  hint?: string
  /** Overrides default model label in AdvancedTab (default: "deployment default"). */
  defaultLabel?: string
  /** Optional label formatter for extraction model keys so opaque host keys are never printed raw. */
  labelForKey?: (
    key: string | undefined,
    listing: ExtractionModelListing | null,
    context?: {
      connections?: readonly ModelConnection[]
      extractionRoutes?: ProviderConfigExtractionRoutes
      role?: 'fields' | 'reasoning'
    },
  ) => string
  /** When true (Desktop), an unset `reasoning` extraction model inherits the `fields` model. */
  reasoningFollowsFields?: boolean
}

export type ProviderConfigCapabilities = {
  /** Optional allowlist/ordering of provider kinds shown by the host. */
  providers?: readonly ProviderKind[]
  /** `'browser'` (Web default, localStorage) vs `'keychain'` (Desktop OS keychain + Remember toggle). */
  keyPersistence?: 'browser' | 'keychain'
  /**
   * Optional host capability predicate for Article settings and historical reader versions.
   * Return an explanatory reason when an Article combination is unsupported, or `null` when allowed.
   */
  articleIssue?: (settings: ExtractionSettings) => string | null
  /**
   * Optional host capability predicate for a connection's Base URL (e.g. Desktop fixed official hosts).
   * Return an error message when disallowed, or `null` when valid.
   */
  baseUrlIssue?: (provider: ProviderKind, baseUrl: string) => string | null
  /**
   * Optional canonicalizer for Base URLs (e.g. Desktop trailing-slash / default-port normalization)
   * so canonically equivalent URL edits never drop or delete stored credentials.
   */
  normalizeBaseUrl?: (provider: ProviderKind, baseUrl: string | null) => string | null
  /** Optional wording customization for Step 3 (Extracting data) and AdvancedTab model summary. */
  extractionModelCopy?: ProviderConfigExtractionModelCopy
  /** Optional wording customization for Step 1 (Reading documents). */
  ingestionSourceCopy?: string
  /** The ingestion listing reports installed device models instead of a server's serving status. */
  localIngestion?: boolean
  /** Optional render slot for host-managed provider runtimes (e.g. Codex CLI / Claude Code CLI status). */
  renderProviderRuntime?: (
    provider: ProviderKind,
    connection?: ModelConnection,
    context?: { onRefreshModels?: () => void },
  ) => ReactNode
  /** When true (Desktop), CLI providers (Codex CLI, Claude Code) can be added/managed as user connections. */
  allowCliConnections?: boolean
  /**
   * How Step 3 (`Extracting data`) picks `fields` and `reasoning` models:
   * - `'listing'` (Web default): server `extractionListing` via `ListingPicker`
   * - `'connections'` (Desktop): user connections & probed catalogs via `RoutePicker`
   */
  extractionRouteMode?: 'listing' | 'connections'
  /**
   * Optional predicate controlling whether a connection may be probed automatically on load/edit.
   * When returning `false` (e.g. new/re-addressed remote HTTP endpoints OR newly typed replacement
   * API keys on Desktop), probing waits for the researcher's explicit "Check connection" click so
   * credentials are never transmitted without confirmation.
   */
  shouldAutoProbe?: (connection: ModelConnection, context?: { hasTypedKey?: boolean }) => boolean
  /**
   * When true (Desktop), `buildApplyKeys` only places explicitly user-removed keys into `removedKeys`
   * and delegates automatic address-change key removal to the backend's canonical URL comparison.
   */
  serverManagesAddressKeyRemoval?: boolean
  /**
   * Optional editor-scope subscription invoked whenever a shared provider runtime (e.g. Codex CLI
   * or Claude Code CLI) changes authentication or installation state across tabs so every connection
   * of that provider invalidates (`'invalidate'`) or re-probes (`'refresh'`, default) its catalog.
   */
  subscribeProviderRuntimeRefresh?: (
    listener: (provider: ProviderKind, action?: 'refresh' | 'invalidate') => void,
  ) => () => void
}

export type ProviderConfigExtractionRoutes = {
  fields: Route | null
  reasoning: Route | null
}

export type ProviderConfigLoadResult = {
  config: ModelConfig
  providers: ProviderDescriptor[]
  deployment: DeploymentModels
  /**
   * The host's model listings when it reads them with its configuration (Desktop). `null` when it cannot list them,
   * or when it reads them apart through `readExtractionListing` / `readIngestionListing` (Web).
   */
  extractionListing: ExtractionModelListing | null
  ingestionListing: IngestionModelListing | null
  keyStates: Record<string, ProviderConfigKeyState>
  /** When false (Desktop OS keychain unavailable/locked), disables persistent keychain opt-in. Defaults to true. */
  keychainAvailable?: boolean
  ocrModel?: string | null
  extractionRoutes?: ProviderConfigExtractionRoutes
  /** Monotonic host configuration revision used to fence Apply against stale editors. */
  configRevision?: number
  /** Connection IDs whose local browser credential deletion previously failed and still requires retry (P4R6-4). */
  pendingKeyRemovals?: readonly string[]
}

export type ProviderConfigProbeInput = {
  connection: ModelConnection
  /** Key typed in the current draft (never read back from storage on Desktop). */
  typedKey?: string
  /** True when the host should probe using the connection's already-stored credential by reference. */
  useStoredKey?: boolean
}

export type ProviderConfigApplyKey = {
  connectionId: string
  key: string
  remember?: boolean
}

export type ProviderConfigApplyInput = {
  config: ModelConfig
  keys: ProviderConfigApplyKey[]
  removedKeys: string[]
  /** Retained failed-removal IDs from an earlier Apply; reconciled against their captured revision instead of unconditionally deleting (P4R7-5). */
  retryRemovedKeys?: string[]
  /** True when Apply carries ONLY retained removal retries (no draft config or key edits); avoids resubmitting stale config (P4R8-3). */
  retryOnly?: boolean
  ocrModel?: string | null
  extractionRoutes?: ProviderConfigExtractionRoutes
  /** Expected host configuration revision loaded by this editor (rejects stale Apply with `config_conflict`). */
  expectedConfigRevision?: number
}

export type ProviderConfigKeyPersistenceFailure = {
  message: string
  failedSaves: string[]
  failedRemoves: string[]
}

export type ProviderConfigApplyResult =
  | ModelConfig
  | {
      config: ModelConfig
      configRevision?: number
      keyPersistenceFailure?: ProviderConfigKeyPersistenceFailure
    }

/**
 * Single transport contract backing Studio's Model Configuration orchestrators:
 * `ProviderConfigPage`, `useProviderConfigDraft`, `useProbeLifecycle`, `ConnectionsTab`,
 * `ModelsTab`, `AdvancedTab`, and `AdvancedGuide`.
 *
 * Web Studio's configuration page uses `createDefaultHttpProviderConfigApi(accountId)`.
 * The standalone hook falls back to `defaultHttpProviderConfigApi`.
 * Desktop injects an IPC-backed implementation via `<ProviderConfigApiProvider>` and activates
 * `setDefaultProviderConfigApiForbidden(true)` so any uninjected HTTP or `localStorage` key access
 * fails closed immediately.
 */
export type ProviderConfigApi = {
  /** Account/profile scope identifier (replaces `ResearcherSessionContext` when injected). */
  scopeId: () => string
  capabilities?: ProviderConfigCapabilities
  load: (signal?: AbortSignal) => Promise<ProviderConfigLoadResult>
  /**
   * Optional reads of the host's model listings apart from `load`, so a slow listing never holds back the editor:
   * it renders with the configuration and each listing fills in when it arrives. Each resolves to `null` when the
   * host cannot list its models. A host without them returns its listings from `load`.
   */
  readExtractionListing?: (signal?: AbortSignal) => Promise<ExtractionModelListing | null>
  readIngestionListing?: (signal?: AbortSignal) => Promise<IngestionModelListing | null>
  probe: (input: ProviderConfigProbeInput, signal?: AbortSignal) => Promise<ProbeResult>
  apply: (input: ProviderConfigApplyInput, signal?: AbortSignal) => Promise<ProviderConfigApplyResult>
  /** Optional read-back of actual persisted key states (e.g. Web browser storage verification). */
  readKeyStates?: () => Record<string, ProviderConfigKeyState>
  subscribeSaved?: (listener: (config: ModelConfig) => void) => () => void
}

function browserKeyStates(accountId: string): Record<string, ProviderConfigKeyState> {
  const stored = storedModelKeys(accountId)
  const result: Record<string, ProviderConfigKeyState> = {}
  for (const [id, entry] of Object.entries(stored)) {
    result[id] = {
      hasKey: true,
      credential: 'remembered',
      provider: entry.provider,
      baseUrl: entry.baseUrl,
    }
  }
  return result
}

// Web reads kei-exp's listings apart from `/api/model_config`: a listing that fails, or is cancelled, is null.
async function readWebExtractionListing(signal?: AbortSignal): Promise<ExtractionModelListing | null> {
  assertDefaultProviderConfigApiAllowed()
  return readExtractionModels(signal).catch(() => null)
}

async function readWebIngestionListing(signal?: AbortSignal): Promise<IngestionModelListing | null> {
  assertDefaultProviderConfigApiAllowed()
  return readIngestionModels(signal).catch(() => null)
}

/**
 * Builds the default Web Studio `ProviderConfigApi` bound to a signed-in Researcher Account ID,
 * wrapping `/api/model_config`, `/api/model_probe`, `/api/extraction-models`, `/api/ingestion-models`,
 * and browser `modelKeyStore` + `sendModelKeys`.
 */
export function createDefaultHttpProviderConfigApi(accountId: string): ProviderConfigApi {
  assertDefaultProviderConfigApiAllowed()
  let lastKnownConfig: ModelConfig | null = null
  return {
    scopeId() {
      assertDefaultProviderConfigApiAllowed()
      return accountId
    },
    capabilities: {
      keyPersistence: 'browser',
    },
    async load(signal) {
      assertDefaultProviderConfigApiAllowed()
      // P4R6-4 & P4R8-6: Reconcile any earlier failed local key deletions now if browser storage has recovered
      // and propagate any newly written tombstone revisions to Studio immediately.
      const { reconciled } = reconcilePendingKeyRemovals(accountId)
      if (reconciled.length > 0) void sendModelKeys(accountId, reconciled)
      const modelConfig = await getModelConfig(signal)
      lastKnownConfig = modelConfig.config
      const pendingKeyRemovals = getPendingKeyRemovals(accountId)
      return {
        config: modelConfig.config,
        providers: modelConfig.providers,
        deployment: modelConfig.deployment,
        // Read apart by `readExtractionListing` / `readIngestionListing`, so a slow kei-exp never holds the editor.
        extractionListing: null,
        ingestionListing: null,
        keyStates: browserKeyStates(accountId),
        ...(pendingKeyRemovals.length > 0 ? { pendingKeyRemovals } : {}),
      }
    },
    readExtractionListing: readWebExtractionListing,
    readIngestionListing: readWebIngestionListing,
    async probe({ connection, typedKey, useStoredKey }, signal) {
      assertDefaultProviderConfigApiAllowed()
      const credential =
        typedKey !== undefined
          ? typedKey
          : useStoredKey
            ? (modelKeyFor(accountId, connection) ?? undefined)
            : undefined
      return probeModelConnection(connection, {
        ...(credential === undefined ? {} : { credential }),
        signal,
      })
    },
    readKeyStates() {
      assertDefaultProviderConfigApiAllowed()
      return browserKeyStates(accountId)
    },
    async apply({ config, keys, removedKeys, retryRemovedKeys, retryOnly }, signal) {
      assertDefaultProviderConfigApiAllowed()
      const freshKeyIds = new Set(keys.map(({ connectionId }) => connectionId))
      const freshRemovedIds = new Set(removedKeys)
      const retryIds = (retryRemovedKeys ?? []).filter((id) => !freshKeyIds.has(id) && !freshRemovedIds.has(id))

      // P4R8-3: Reconcile retained failed local removals BEFORE submitting any server configuration.
      const preReconcile = reconcilePendingKeyRemovals(accountId)
      const liveBefore = storedModelKeys(accountId)
      const supersededIds = new Set<string>(preReconcile.superseded)
      for (const id of retryIds) {
        if (Object.hasOwn(liveBefore, id)) supersededIds.add(id)
      }

      // P4R8-3 & P4R8-8: Retry-only Apply MUST NOT resubmit stale configuration over another tab's update
      // and MUST NOT re-queue unverifiable `remaining` removals as fresh attempts!
      if (retryOnly && keys.length === 0 && removedKeys.length === 0) {
        if (preReconcile.reconciled.length > 0) {
          void sendModelKeys(accountId, preReconcile.reconciled)
        }
        let resolvedConfig = config
        if (supersededIds.size > 0) {
          try {
            const latest = await getModelConfig(signal)
            resolvedConfig = latest.config
            lastKnownConfig = latest.config
          } catch {
            resolvedConfig = {
              ...config,
              connections: config.connections.map((conn) =>
                supersededIds.has(conn.id) ? { ...conn, hasKey: true } : conn,
              ),
            }
          }
        }
        if (preReconcile.remaining.length > 0) {
          return {
            config: resolvedConfig,
            keyPersistenceFailure: {
              message:
                'Configuration was saved, but this browser could not remove an API key from browser storage. Clear site storage or click Apply again to retry.',
              failedSaves: [],
              failedRemoves: preReconcile.remaining,
            },
          }
        }
        return resolvedConfig
      }

      // P4R8-3: When the editor has additional edits alongside retained removal retries, reject stale
      // config changes before PUT if another tab already replaced a retried connection's credential.
      if (retryIds.length > 0) {
        for (const id of supersededIds) {
          if (freshKeyIds.has(id) || freshRemovedIds.has(id)) continue
          const liveEntry = liveBefore[id]
          if (!liveEntry) continue
          const submitted = config.connections.find((item) => item.id === id)
          if (!submitted || !submitted.hasKey || !sameModelKeyAddress(liveEntry, submitted)) {
            throw new ModelConfigApiError(
              409,
              'config_conflict',
              'Model configuration changed in another tab. Reload before applying your edits.',
            )
          }
        }
        if (preReconcile.remaining.length > 0 && lastKnownConfig) {
          try {
            const currentServer = await getModelConfig(signal)
            for (const id of retryIds) {
              const prevConn = lastKnownConfig.connections.find((item) => item.id === id)
              const liveConn = currentServer.config.connections.find((item) => item.id === id)
              if (
                prevConn?.hasKey !== liveConn?.hasKey ||
                prevConn?.provider !== liveConn?.provider ||
                prevConn?.baseUrl !== liveConn?.baseUrl
              ) {
                throw new ModelConfigApiError(
                  409,
                  'config_conflict',
                  'Model configuration changed in another tab. Reload before applying your edits.',
                )
              }
            }
          } catch (error) {
            if (error instanceof ModelConfigApiError) throw error
          }
        }
      }

      const state = await putModelConfig(config, signal)
      // P4R6-9: Derive implicit key removals from last loaded server config vs committed config as well
      // as newly requested `removedKeys`, so inaccessible storage during editor init never silently drops deletions.
      // P4R7-5: Retained `retryRemovedKeys` stay strictly separate and are reconciled against their original
      // revision so a retry from an open editor never deletes another tab's newer verified replacement!
      const explicitAndDerivedRemovals = new Set<string>(removedKeys)
      if (lastKnownConfig) {
        for (const prev of lastKnownConfig.connections) {
          if (!prev.hasKey) continue
          const next = state.config.connections.find((item) => item.id === prev.id)
          const addressChanged =
            next !== undefined && (prev.provider !== next.provider || prev.baseUrl !== next.baseUrl)
          if (!next || !next.hasKey || addressChanged) {
            explicitAndDerivedRemovals.add(prev.id)
          }
        }
      }
      const dropped = new Set<string>()
      const savedOk = new Set<string>()
      const failedSaves: string[] = []
      const failedRemoves: string[] = []
      for (const { connectionId, key } of keys) {
        const connection = state.config.connections.find((item) => item.id === connectionId)
        if (connection?.hasKey) {
          const outcome = await saveModelKeyDetailedLocked(accountId, connection, key)
          if (outcome === 'saved') {
            savedOk.add(connectionId)
          } else {
            failedSaves.push(connectionId)
            // P4R8-4: If another tab concurrently replaced this slot (`'superseded'`), never hand off `null` over it!
            if (outcome !== 'superseded') dropped.add(connectionId)
          }
        }
      }
      for (const id of explicitAndDerivedRemovals) {
        if (savedOk.has(id)) continue
        if (!(await removeModelKeyLocked(accountId, id))) {
          failedRemoves.push(id)
        }
        dropped.add(id)
      }
      for (const id of preReconcile.reconciled) {
        if (!savedOk.has(id)) dropped.add(id)
      }
      // P4R6-4 & P4R8-8: Reconcile any surviving failed local removals without re-adding unverifiable
      // `remaining` removals into `dropped` as fresh attempts!
      const postReconcile = reconcilePendingKeyRemovals(accountId)
      for (const id of postReconcile.reconciled) {
        if (!savedOk.has(id)) dropped.add(id)
      }
      for (const id of [...preReconcile.remaining, ...postReconcile.remaining]) {
        if (savedOk.has(id) || postReconcile.reconciled.includes(id) || postReconcile.superseded.includes(id)) {
          continue
        }
        if (!failedRemoves.includes(id) && !failedSaves.includes(id)) {
          failedRemoves.push(id)
        }
      }
      for (const id of retainModelKeys(accountId, state.config.connections)) {
        if (savedOk.has(id)) continue
        dropped.add(id)
        if (isModelKeySuppressed(accountId, id) && !failedRemoves.includes(id) && !failedSaves.includes(id)) {
          failedRemoves.push(id)
        }
      }
      lastKnownConfig = state.config
      const handoff = await sendModelKeysDetailed(accountId, [...dropped], {
        rebaseIds: [...savedOk, ...explicitAndDerivedRemovals],
      })
      for (const id of savedOk) {
        if (handoff.unaccepted.includes(id) || Object.hasOwn(handoff.rejected, id)) {
          if (!failedSaves.includes(id)) failedSaves.push(id)
        }
      }
      for (const id of dropped) {
        if (Object.hasOwn(handoff.rejected, id) && !failedRemoves.includes(id)) {
          failedRemoves.push(id)
        }
      }
      if (failedSaves.length > 0 || failedRemoves.length > 0) {
        const message =
          failedSaves.length > 0 && failedRemoves.length > 0
            ? 'Configuration was saved, but this browser could not save or remove some API keys (storage may be blocked or full). Free or enable browser storage, then click Apply again.'
            : failedSaves.length > 0
              ? 'Configuration was saved, but this browser could not store your API key (storage may be blocked or full). Free or enable browser storage, then click Apply again.'
              : 'Configuration was saved, but this browser could not remove an API key from browser storage. Clear site storage or click Apply again to retry.'
        return {
          config: state.config,
          keyPersistenceFailure: { message, failedSaves, failedRemoves },
        }
      }
      return state.config
    },
    subscribeSaved(listener) {
      assertDefaultProviderConfigApiAllowed()
      return onModelConfigSaved(listener)
    },
  }
}

export const defaultHttpProviderConfigApi: ProviderConfigApi = {
  scopeId() {
    assertDefaultProviderConfigApiAllowed()
    return ''
  },
  capabilities: {
    keyPersistence: 'browser',
  },
  async load(signal) {
    assertDefaultProviderConfigApiAllowed()
    const modelConfig = await getModelConfig(signal)
    return {
      config: modelConfig.config,
      providers: modelConfig.providers,
      deployment: modelConfig.deployment,
      extractionListing: null,
      ingestionListing: null,
      keyStates: {},
    }
  },
  readExtractionListing: readWebExtractionListing,
  readIngestionListing: readWebIngestionListing,
  async probe({ connection, typedKey }, signal) {
    assertDefaultProviderConfigApiAllowed()
    return probeModelConnection(connection, {
      ...(typedKey === undefined ? {} : { credential: typedKey }),
      signal,
    })
  },
  async apply({ config }, signal) {
    assertDefaultProviderConfigApiAllowed()
    const state = await putModelConfig(config, signal)
    return state.config
  },
  subscribeSaved(listener) {
    assertDefaultProviderConfigApiAllowed()
    return onModelConfigSaved(listener)
  },
}

export function getDefaultProviderConfigApi(): ProviderConfigApi {
  assertDefaultProviderConfigApiAllowed()
  return defaultHttpProviderConfigApi
}

export const ProviderConfigApiContext = createContext<ProviderConfigApi | null>(null)

export function useProviderConfigApi(): ProviderConfigApi {
  const api = useContext(ProviderConfigApiContext)
  if (api) return api
  return getDefaultProviderConfigApi()
}
