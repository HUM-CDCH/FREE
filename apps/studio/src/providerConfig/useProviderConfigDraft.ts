import { decodeExtractionRouteKey } from '../../shared/modelTargetKey'
import { useState } from 'react'
import {
  canonicalArticle,
  extractionSettingsIssues,
  extractionSettingsSchema,
  REFERENCE_ARTICLE,
  settingsShapeIssues,
  type ArticleSettings,
  type ExtractionSettings,
  type MethodIssue,
  type UnifiedCatalogPreference,
} from 'extraction/extraction-method'
import type { ExtractionModelRole } from '../../shared/extraction.contract'
import {
  modelKeyIssue,
  type IngestionModelRole,
  type ModelConfig,
  type ModelConnection,
  type ProviderDescriptor,
  type ProviderKind,
  type Route,
  type RouteKey,
} from '../../shared/modelConfig.contract'
import { modelKeyFor, removeModelKey, retainModelKeys, saveModelKey } from '../modelKeys/modelKeyStore'
import type {
  ProviderConfigApplyKey,
  ProviderConfigExtractionRoutes,
  ProviderConfigKeyState,
} from '../providerConfigApi'
import {
  NUMBER_MESSAGES,
  orderedArticle,
  orderedCatalog,
  type AdvancedStrategy,
  type ArticleKey,
  type NumberPath,
} from './advancedSettings'
import { probesDiffer, type ProbeCredential } from './useProbeLifecycle'

/** A key typed in this draft, or `null`: the stored key is removed on Apply. */
export type KeyEdit = string | null
export type ProviderConfigDraft = ReturnType<typeof useProviderConfigDraft>

type DraftInputs = {
  accountId: string
  providers: readonly ProviderDescriptor[]
  scheduleProbe: (connection: ModelConnection, credential: ProbeCredential) => void
  cancelProbe: (connectionId: string) => void
  disposeProbe: (connectionId: string) => void
  /** Host-supplied stored-key availability map (never carries plaintext secrets). */
  keyStates?: Readonly<Record<string, ProviderConfigKeyState>>
  /** `'browser'` (Web default) vs `'keychain'` (Desktop OS keychain with per-key Remember toggle). */
  keyPersistence?: 'browser' | 'keychain'
  /** Whether persistent OS keychain storage is available when `keyPersistence === 'keychain'`. */
  keychainAvailable?: boolean
  /** Optional host capability predicate for Article settings. */
  articleIssue?: (settings: ExtractionSettings) => string | null
  /** Optional host capability predicate for connection Base URLs. */
  baseUrlIssue?: (provider: ProviderKind, baseUrl: string) => string | null
  /** Optional Base URL canonicalizer so canonically equivalent URL edits never drop stored keys. */
  normalizeBaseUrl?: (provider: ProviderKind, baseUrl: string | null) => string | null
  /** When true (Desktop), backend decides automatic key removal on canonical endpoint change. */
  serverManagesAddressKeyRemoval?: boolean
}

export function draftConnection(provider: ProviderDescriptor): ModelConnection {
  return {
    id: crypto.randomUUID(),
    name: provider.label,
    provider: provider.kind,
    baseUrl: provider.transport === 'cli' ? null : (provider.defaultBaseUrl ?? ''),
    hasKey: provider.authentication === 'managed',
  }
}

/** The document as Apply would store it, for the unsaved-changes check: under full source the inactive context ceiling
 *  is stored as the reference value (design §2), so a ceiling left behind by a bounded draft changes nothing. */
function comparable(config: ModelConfig): ModelConfig {
  const article = config.extractionSettings.article
  if (!article) return config
  return { ...config, extractionSettings: { ...config.extractionSettings, article: canonicalArticle(orderedArticle(article)) } }
}

const EMPTY_EXTRACTION_ROUTES: ProviderConfigExtractionRoutes = { fields: null, reasoning: null }

function encodeExtractionRouteKey(route: Route): string {
  const direct = `${route.connectionId}:${route.modelId}`
  return direct.length <= 128 ? direct : `${route.connectionId}:${route.modelId.slice(0, 128 - route.connectionId.length - 1)}`
}

export function useProviderConfigDraft({
  accountId,
  providers,
  scheduleProbe,
  cancelProbe,
  disposeProbe,
  keyStates,
  keyPersistence = 'browser',
  keychainAvailable = true,
  articleIssue,
  baseUrlIssue,
  normalizeBaseUrl,
  serverManagesAddressKeyRemoval = false,
}: DraftInputs) {
  const [saved, setSaved] = useState<ModelConfig | null>(null)
  const [draft, setDraft] = useState<ModelConfig | null>(null)
  const [savedExtractionRoutes, setSavedExtractionRoutes] = useState<ProviderConfigExtractionRoutes>(EMPTY_EXTRACTION_ROUTES)
  const [extractionRoutes, setExtractionRoutes] = useState<ProviderConfigExtractionRoutes>(EMPTY_EXTRACTION_ROUTES)
  const [keyEdits, setKeyEdits] = useState<Readonly<Record<string, KeyEdit>>>({})
  /** Connection IDs whose local credential removal failed after server commit and must be retried on Apply (P4R5-12, P4R5-13). */
  const [pendingKeyRemovals, setPendingKeyRemovals] = useState<ReadonlySet<string>>(() => new Set())
  /** Per-connection keychain persistence choice when `keyPersistence === 'keychain'` (defaults to `false`, session-only). */
  const [keyRemember, setKeyRememberMap] = useState<Readonly<Record<string, boolean>>>({})
  /** Number text that is not a whole number, by path: kept as typed, never clamped, and it blocks Apply. */
  const [numberEdits, setNumberEdits] = useState<Readonly<Partial<Record<NumberPath, string>>>>({})
  const descriptor = (connection: Pick<ModelConnection, 'provider'>) => providers.find(({ kind }) => kind === connection.provider)
  const withoutEdit = (id: string) => {
    setKeyEdits((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)))
    setKeyRememberMap((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)))
  }
  const connectionOf = (id: string) => draft?.connections.find((connection) => connection.id === id)
  const replaceConnection = (next: ModelConnection) =>
    setDraft((current) => current && { ...current, connections: current.connections.map((item) => (item.id === next.id ? next : item)) })

  const sameBaseUrl = (provider: ProviderKind, first: string | null | undefined, second: string | null | undefined): boolean => {
    const a = first ?? null
    const b = second ?? null
    if (normalizeBaseUrl) {
      return normalizeBaseUrl(provider, a) === normalizeBaseUrl(provider, b)
    }
    return a === b
  }

  /** True when the host holds a stored key bound to this connection's exact provider and base URL. */
  function hasStoredKey(connection: Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>): boolean {
    if (keyStates !== undefined) {
      const state = keyStates[connection.id]
      if (!state?.hasKey) return false
      if (state.provider !== undefined && state.provider !== connection.provider) return false
      if (state.baseUrl !== undefined && !sameBaseUrl(connection.provider, state.baseUrl, connection.baseUrl)) return false
      return true
    }
    return modelKeyFor(accountId, connection) !== null
  }

  function storedKeyCredential(connection: Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>): ProviderConfigKeyState['credential'] {
    if (!hasStoredKey(connection)) return 'none'
    return keyStates?.[connection.id]?.credential ?? 'remembered'
  }

  function storedProbeCredential(connection: ModelConnection): ProbeCredential {
    if (keyStates !== undefined) {
      return hasStoredKey(connection) ? { kind: 'stored' } : undefined
    }
    return modelKeyFor(accountId, connection) ?? undefined
  }

  /** What a probe of `connection` may carry: nothing for a keyless connection; for one with a key, the key typed in
   *  this draft, else a stored-key reference (or browser key in standalone Web tests). `undefined`: not probed. */
  function credentialFor(connection: ModelConnection): ProbeCredential {
    if (!connection.hasKey) return null
    const edit = keyEdits[connection.id]
    if (typeof edit === 'string') return edit
    if (edit === null || pendingKeyRemovals.has(connection.id)) return undefined
    return storedProbeCredential(connection)
  }

  function initialize(
    config: ModelConfig,
    initialExtractionRoutes?: ProviderConfigExtractionRoutes,
    initialPendingKeyRemovals?: Iterable<string>,
    initialConnection?: ModelConnection,
  ): void {
    const resolvedRoutes: ProviderConfigExtractionRoutes = initialExtractionRoutes ?? {
      fields: decodeExtractionRouteKey(config.extractionModels.fields),
      reasoning: decodeExtractionRouteKey(config.extractionModels.reasoning),
    }
    setSaved(config)
    setDraft(initialConnection ? { ...config, connections: [...config.connections, initialConnection] } : config)
    setSavedExtractionRoutes(resolvedRoutes)
    setExtractionRoutes(resolvedRoutes)
    setKeyEdits({})
    setPendingKeyRemovals(new Set(initialPendingKeyRemovals ?? []))
    setKeyRememberMap({})
    setNumberEdits({})
  }

  function setKeyRemember(id: string, remember: boolean): void {
    setKeyRememberMap((current) => ({ ...current, [id]: remember }))
  }

  /** The single route setter: a route is {connectionId, modelId}, or null (the deployment default; for Schema
   *  Suggestion, the Assistant model). */
  function assign(task: RouteKey, target: Route | null): void {
    setDraft((current) => current && { ...current, routes: { ...current.routes, [task]: target } })
  }

  /** '' hands the role back to the deployment's default. */
  function setExtractionModel(role: ExtractionModelRole, key: string): void {
    setDraft((current) => {
      if (!current) return current
      const extractionModels = { ...current.extractionModels }
      if (key) extractionModels[role] = key
      else delete extractionModels[role]
      return { ...current, extractionModels }
    })
    setExtractionRoutes((current) => ({ ...current, [role]: decodeExtractionRouteKey(key) }))
  }

  /** Sets a connection-backed Extraction route (`fields` or `reasoning`) when `extractionRouteMode === 'connections'`. */
  function setExtractionRoute(role: ExtractionModelRole, route: Route | null): void {
    setExtractionRoutes((current) => ({ ...current, [role]: route }))
    setDraft((current) => {
      if (!current) return current
      const extractionModels = { ...current.extractionModels }
      if (route) extractionModels[role] = encodeExtractionRouteKey(route)
      else delete extractionModels[role]
      return { ...current, extractionModels }
    })
  }

  /** '' hands the role back to kei's default. Applies to new ingestions and reprocessing only. */
  function setIngestionModel(role: IngestionModelRole, key: string): void {
    setDraft((current) => {
      if (!current) return current
      const ingestionModels = { ...current.ingestionModels }
      if (key) ingestionModels[role] = key
      else delete ingestionModels[role]
      return { ...current, ingestionModels }
    })
  }

  function addConnection(kind: ProviderKind): string | null {
    const provider = providers.find((item) => item.kind === kind)
    if (!provider) return null
    const connection = draftConnection(provider)
    setDraft((current) => current && { ...current, connections: [...current.connections, connection] })
    scheduleProbe(connection, connection.hasKey ? undefined : null)
    return connection.id
  }

  function updateConnection(id: string, change: Partial<Pick<ModelConnection, 'name' | 'baseUrl'>>): void {
    const connection = connectionOf(id)
    if (!connection) return
    const next = { ...connection, ...change }
    replaceConnection(next)
    if (change.baseUrl === undefined || sameBaseUrl(connection.provider, change.baseUrl, connection.baseUrl)) {
      // A rename or canonically equivalent URL edit (e.g. trailing slash) keeps credentials intact.
      if (probesDiffer(connection, next)) scheduleProbe(next, credentialFor(next))
      return
    }
    // A key belongs to one API base. A new base drops the typed key at once and supersedes the probe the old input
    // scheduled; any stored key stays bound to the old base and is never sent to the new one.
    cancelProbe(id)
    withoutEdit(id)
    scheduleProbe(next, next.hasKey ? storedProbeCredential(next) : null)
  }

  function setKey(id: string, key: string): void {
    const connection = connectionOf(id)
    if (!connection) return
    const next = { ...connection, hasKey: true }
    replaceConnection(next)
    if (key) setKeyEdits((current) => ({ ...current, [id]: key }))
    else withoutEdit(id)
    scheduleProbe(next, key || storedProbeCredential(next))
  }

  function removeKey(id: string): void {
    const connection = connectionOf(id)
    if (!connection) return
    const managed = descriptor(connection)?.authentication === 'managed'
    const next = { ...connection, hasKey: managed }
    replaceConnection(next)
    setKeyEdits((current) => ({ ...current, [id]: null }))
    cancelProbe(id)
    if (!managed) scheduleProbe(next, null)
  }

  /** An optional-key connection whose key is not in this browser can be used without one instead. */
  function connectWithoutKey(id: string): void {
    const connection = connectionOf(id)
    if (!connection || descriptor(connection)?.authentication !== 'optional') return
    const next = { ...connection, hasKey: false }
    replaceConnection(next)
    withoutEdit(id)
    scheduleProbe(next, null)
  }

  function removeConnection(id: string): void {
    setExtractionRoutes((current) => ({
      fields: current.fields?.connectionId === id ? null : current.fields,
      reasoning: current.reasoning?.connectionId === id ? null : current.reasoning,
    }))
    setDraft((current) => {
      if (!current) return current
      const extractionModels = { ...current.extractionModels }
      if (extractionRoutes.fields?.connectionId === id || extractionModels.fields?.startsWith(`${id}:`)) {
        delete extractionModels.fields
      }
      if (extractionRoutes.reasoning?.connectionId === id || extractionModels.reasoning?.startsWith(`${id}:`)) {
        delete extractionModels.reasoning
      }
      return {
        ...current,
        connections: current.connections.filter((item) => item.id !== id),
        routes: {
          schemaSuggestion: current.routes.schemaSuggestion?.connectionId === id ? null : current.routes.schemaSuggestion,
          interaction: current.routes.interaction?.connectionId === id ? null : current.routes.interaction,
        },
        extractionModels,
      }
    })
    withoutEdit(id)
    disposeProbe(id)
  }

  /** An absent member is service defaults. Members stay in the saved order (Article, then Catalog), so a strategy
   *  removed and customized again is not an unsaved change. */
  function setSettings(change: (settings: ModelConfig['extractionSettings']) => ModelConfig['extractionSettings']): void {
    setDraft((current) => {
      if (!current) return current
      const { article, catalog } = change(current.extractionSettings)
      return { ...current, extractionSettings: { ...(article ? { article } : {}), ...(catalog ? { catalog } : {}) } }
    })
  }

  /** Customize: that strategy's override starts from Studio's defaults (`REFERENCE_ARTICLE` with windows, or an empty
   *  unified Catalog group) and no number text is left over from before. */
  function customize(strategy: AdvancedStrategy): void {
    setSettings((settings) => ({ ...settings, [strategy]: strategy === 'article' ? orderedArticle(REFERENCE_ARTICLE) : { unified: {} } }))
    setNumberEdits((edits) => Object.fromEntries(Object.entries(edits).filter(([path]) => !path.startsWith(`${strategy}.`))))
  }

  /** Use service defaults: removes only that strategy's override; Models, Connections and the other strategy stay. */
  function useServiceDefaults(strategy: AdvancedStrategy): void {
    setSettings((settings) => ({ ...settings, [strategy]: undefined }))
    setNumberEdits((edits) => Object.fromEntries(Object.entries(edits).filter(([path]) => !path.startsWith(`${strategy}.`))))
  }

  /** `undefined` switches an optional factor off (omitted, never null). A parent change keeps its children as they are,
   *  except that verification off also clears large checks. */
  function setArticle<K extends ArticleKey>(key: K, value: ArticleSettings[K] | undefined): void {
    // Large checks, on by default, mean nothing without verification: turning it off clears them in the same change.
    const cleared = key === 'grounding' && value === 'off' ? { grounding_overflow: undefined } : {}
    setSettings((settings) => settings.article ? { ...settings, article: orderedArticle({ ...settings.article, [key]: value, ...cleared }) } : settings)
  }

  /** A starting point, and its Undo: the whole Article override, or none, with the Article number text that goes with
   *  it (none by default; Undo passes the `numberEdits` it kept, and only their Article paths are restored). */
  function replaceArticle(article: ArticleSettings | undefined, articleEdits: Readonly<Partial<Record<NumberPath, string>>> = {}): void {
    setSettings((settings) => ({ ...settings, article: article && orderedArticle(article) }))
    const isArticle = ([path]: [string, unknown]) => path.startsWith('article.')
    setNumberEdits((edits) => ({
      ...Object.fromEntries(Object.entries(edits).filter((entry) => !isArticle(entry))),
      ...(article ? Object.fromEntries(Object.entries(articleEdits).filter(isArticle)) : {}),
    }))
  }

  /** Sets one unified Catalog control; `undefined` leaves it to the service defaults. */
  function setUnified(key: keyof UnifiedCatalogPreference, value: UnifiedCatalogPreference[typeof key] | undefined): void {
    setSettings((settings) => ({ ...settings, catalog: orderedCatalog({ unified: { ...settings.catalog?.unified, [key]: value } }) }))
  }

  /** Digits only: a whole number reaches the draft (its minimum is then the contract's to report); any other text
   *  stays in the input, marked invalid, and blocks Apply. Nothing is clamped or rounded. */
  function setNumber(path: NumberPath, text: string): void {
    const [scope, member, key] = path.split('.') as [AdvancedStrategy, string, string]
    if (member === 'unified' && text === '') {  // cleared: Auto input, the stage reserves, the default overlap
      setNumberEdits((edits) => Object.fromEntries(Object.entries(edits).filter(([edited]) => edited !== path)))
      setUnified(key as keyof UnifiedCatalogPreference, undefined)
      return
    }
    if (!/^\d+$/.test(text)) {
      setNumberEdits((edits) => ({ ...edits, [path]: text }))
      return
    }
    setNumberEdits((edits) => {
      const rest = { ...edits }
      delete rest[path]
      return rest
    })
    const value = Number(text)
    if (scope === 'article') setArticle(member as ArticleKey, value as never)
    else setUnified(key as keyof UnifiedCatalogPreference, value)
    // Never parsed here: a value below its minimum must stay in the draft, visible and reported.
  }

  /** Collects typed keys, newly requested removals, and retained failed-removal retries separately (P4R7-5). */
  function buildApplyKeys(config: ModelConfig): {
    keys: ProviderConfigApplyKey[]
    removedKeys: string[]
    retryRemovedKeys: string[]
  } {
    const keys: ProviderConfigApplyKey[] = []
    const removed = new Set<string>()
    for (const [id, edit] of Object.entries(keyEdits)) {
      const connection = config.connections.find((item) => item.id === id)
      if (typeof edit === 'string' && edit !== '' && connection?.hasKey) {
        keys.push({
          connectionId: id,
          key: edit,
          ...(keyPersistence === 'keychain' ? { remember: keychainAvailable ? (keyRemember[id] ?? false) : false } : {}),
        })
      }
      if (edit === null) removed.add(id)
    }
    if (keyStates) {
      for (const [id, state] of Object.entries(keyStates)) {
        if (!state.hasKey || pendingKeyRemovals.has(id)) continue
        const connection = config.connections.find((item) => item.id === id)
        const addressChanged =
          !serverManagesAddressKeyRemoval &&
          connection !== undefined &&
          ((state.provider !== undefined && state.provider !== connection.provider) ||
            (state.baseUrl !== undefined && !sameBaseUrl(connection.provider, state.baseUrl, connection.baseUrl)))
        if (!connection || !connection.hasKey || addressChanged) {
          if (!keys.some((entry) => entry.connectionId === id)) removed.add(id)
        }
      }
    }
    // P4R6-9: Also derive implicit removals from `saved` vs submitted `config` so blocked browser
    // storage during editor initialization (yielding empty `keyStates`) never silently drops deletions.
    if (saved) {
      for (const prev of saved.connections) {
        if (!prev.hasKey) continue
        const next = config.connections.find((item) => item.id === prev.id)
        const addressChanged =
          !serverManagesAddressKeyRemoval &&
          next !== undefined &&
          (prev.provider !== next.provider || !sameBaseUrl(next.provider, prev.baseUrl, next.baseUrl))
        if (!next || !next.hasKey || addressChanged) {
          if (!keys.some((entry) => entry.connectionId === prev.id)) removed.add(prev.id)
        }
      }
    }
    // P4R7-5: Keep retained failed-removal retries separate from newly requested deletions so
    // reconciliation checks their captured revision before deleting or queuing another null handoff.
    const retryRemoved: string[] = []
    for (const id of pendingKeyRemovals) {
      if (!keys.some((entry) => entry.connectionId === id) && !removed.has(id)) {
        retryRemoved.push(id)
      }
    }
    return { keys, removedKeys: [...removed], retryRemovedKeys: retryRemoved }
  }

  /** After Apply: the committed configuration is the new baseline. When `managedKeys` is true (via `ProviderConfigApi`),
   *  key persistence has already been applied by the API and `modelKeyStore` is never touched directly. */
  function commit(
    config: ModelConfig,
    options?: {
      managedKeys?: boolean
      extractionRoutes?: ProviderConfigExtractionRoutes
      /** Connection IDs whose browser key save failed after server commit; retain their typed key edits. */
      retainKeySaves?: ReadonlySet<string>
      /** Connection IDs whose browser key removal failed after server commit; retain independently of keyEdits & connections. */
      retainKeyRemovals?: ReadonlySet<string>
      /** Backward-compatible single-set retention: string saves stay in keyEdits; explicit/implicit removals move to pendingKeyRemovals. */
      retainKeyEdits?: ReadonlySet<string>
    },
  ): string[] {
    if (options?.managedKeys) {
      const preservedKeyEdits: Record<string, KeyEdit> = {}
      const preservedRemember: Record<string, boolean> = {}
      const preservedRemovals = new Set<string>()
      const retainSaves = options.retainKeySaves ?? options.retainKeyEdits
      if (retainSaves && retainSaves.size > 0) {
        for (const id of retainSaves) {
          if (Object.hasOwn(keyEdits, id)) {
            const edit = keyEdits[id]!
            if (typeof edit === 'string') {
              preservedKeyEdits[id] = edit
              if (Object.hasOwn(keyRemember, id)) preservedRemember[id] = keyRemember[id]!
            } else if (edit === null && !options.retainKeyRemovals) {
              preservedRemovals.add(id)
            }
          } else if (!options.retainKeyRemovals) {
            preservedRemovals.add(id)
          }
        }
      }
      if (options.retainKeyRemovals && options.retainKeyRemovals.size > 0) {
        for (const id of options.retainKeyRemovals) preservedRemovals.add(id)
      }
      initialize(config, options.extractionRoutes)
      if (Object.keys(preservedKeyEdits).length > 0) {
        setKeyEdits(preservedKeyEdits)
        setKeyRememberMap(preservedRemember)
        setDraft((current) =>
          current
            ? {
                ...current,
                connections: current.connections.map((conn) =>
                  Object.hasOwn(preservedKeyEdits, conn.id) ? { ...conn, hasKey: true } : conn,
                ),
              }
            : current,
        )
      }
      if (preservedRemovals.size > 0) {
        // P4R5-12 & P4R5-13: Preserve committed managed connections' hasKey declarations and track
        // failed local deletions independently of explicit keyEdits and current connection membership.
        setPendingKeyRemovals(preservedRemovals)
      }
      return []
    }
    const dropped = new Set<string>()
    for (const [id, edit] of Object.entries(keyEdits)) {
      const connection = config.connections.find((item) => item.id === id)
      if (typeof edit === 'string' && connection?.hasKey) saveModelKey(accountId, connection, edit)
      if (edit === null) {
        removeModelKey(accountId, id)
        dropped.add(id)
      }
    }
    for (const id of pendingKeyRemovals) {
      if (typeof keyEdits[id] === 'string') continue
      removeModelKey(accountId, id)
      dropped.add(id)
    }
    for (const id of retainModelKeys(accountId, config.connections)) dropped.add(id)
    initialize(config)
    return [...dropped]
  }

  function discard(): void {
    if (!saved) return
    const keepPendingRemovals = pendingKeyRemovals
    initialize(saved, savedExtractionRoutes)
    if (keepPendingRemovals.size > 0) setPendingKeyRemovals(keepPendingRemovals)
  }

  const hasDraftChanges =
    draft !== null &&
    saved !== null &&
    (JSON.stringify(comparable(draft)) !== JSON.stringify(comparable(saved)) ||
      JSON.stringify(extractionRoutes) !== JSON.stringify(savedExtractionRoutes) ||
      Object.keys(keyEdits).length > 0 ||
      Object.keys(numberEdits).length > 0)

  const dirty = draft !== null && saved !== null && (hasDraftChanges || pendingKeyRemovals.size > 0)

  /** Every Advanced issue the page shows and Apply waits for: shape (minimums, names), cross-field rules, and number
   *  text that is not a whole number. Paths are relative to `extractionSettings`. Each strategy's member is checked on
   *  its own, so a shape issue in one never hides the other's cross-field issues (only Article has cross-field rules).
   *  A draft is never parsed into the draft itself: parsing would fill defaults and could not hold a below-minimum value. */
  const settingsIssues: readonly MethodIssue[] = (() => {
    if (!draft) return []
    const { article, catalog } = draft.extractionSettings
    const member = (name: AdvancedStrategy, value: unknown): MethodIssue[] => {
      if (value === undefined) return []
      const parsed = extractionSettingsSchema.safeParse({ [name]: value })
      return parsed.success ? extractionSettingsIssues(parsed.data) : settingsShapeIssues(parsed.error)
    }
    const found = [...member('article', article), ...member('catalog', catalog)]
    const hostIssue = article !== undefined && articleIssue ? articleIssue(draft.extractionSettings) : null
    if (hostIssue && !found.some((issue) => issue.message === hostIssue)) {
      found.push({ path: 'article.context', message: hostIssue })
    }
    const typed = (Object.keys(numberEdits) as NumberPath[]).map((path) => ({ path, message: NUMBER_MESSAGES[path] }))
    return [...typed, ...found.filter((issue) => !typed.some((edit) => edit.path === issue.path))]
  })()

  /** Typed keys Studio would refuse, by connection ID: Apply waits until corrected. */
  const keyIssues: Readonly<Record<string, string>> = Object.fromEntries(
    Object.entries(keyEdits).flatMap(([id, edit]) => {
      const issue = typeof edit === 'string' && edit !== '' ? modelKeyIssue(edit) : null
      return issue === null ? [] : [[id, issue]]
    }),
  )

  /** Host-disallowed Base URLs (e.g. Desktop fixed official provider hosts), by connection ID. */
  const baseUrlIssues: Readonly<Record<string, string>> = !draft || !baseUrlIssue
    ? {}
    : Object.fromEntries(
        draft.connections.flatMap((connection) => {
          const issue = baseUrlIssue(connection.provider, connection.baseUrl ?? '')
          return issue === null ? [] : [[connection.id, issue]]
        }),
      )

  return {
    draft,
    saved,
    extractionRoutes,
    keyEdits,
    pendingKeyRemovals,
    keyRemember,
    keyIssues,
    baseUrlIssues,
    numberEdits,
    settingsIssues,
    hasDraftChanges,
    dirty,
    descriptor,
    hasStoredKey,
    storedKeyCredential,
    credentialFor,
    buildApplyKeys,
    initialize,
    assign,
    setExtractionModel,
    setExtractionRoute,
    setIngestionModel,
    addConnection,
    updateConnection,
    setKey,
    setKeyRemember,
    removeKey,
    connectWithoutKey,
    removeConnection,
    customize,
    useServiceDefaults,
    setArticle,
    replaceArticle,
    setUnified,
    setNumber,
    commit,
    discard,
  }
}
