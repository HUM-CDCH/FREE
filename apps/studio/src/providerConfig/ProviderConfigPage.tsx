import { type KeyboardEvent, type RefObject, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { isCliProvider } from '../../shared/providerCatalog'
import type { ExtractionModelListing } from '../../shared/extraction.contract'
import type {
  DeploymentModels,
  IngestionModelListing,
  ModelConfig,
  ProviderDescriptor,
  ProviderKind,
} from '../../shared/modelConfig.contract'
import { ResearcherSessionContext } from '../auth/sessionContext'
import {
  apiErrorText,
  assertDefaultProviderConfigApiAllowed,
  createDefaultHttpProviderConfigApi,
  ProviderConfigApiContext,
  type ProviderConfigApi,
  type ProviderConfigApplyKey,
  type ProviderConfigApplyResult,
  type ProviderConfigKeyState,
  type ProviderConfigLoadResult,
} from '../providerConfigApi'
import { Button } from '../ui'
import { AdvancedTab } from './AdvancedTab'
import { ConnectionsTab } from './ConnectionsTab'
import { ModelsTab } from './ModelsTab'
import { probesDiffer, useProbeLifecycle } from './useProbeLifecycle'
import { draftConnection, useProviderConfigDraft } from './useProviderConfigDraft'

type PageProps = {
  /** A direct setup shortcut opens this provider, with an unsaved draft only for an empty account. */
  initialProvider?: ProviderKind
  onClose: () => void
  initialFocusRef?: RefObject<HTMLButtonElement | null>
  /** Notifies host modals while Apply is in flight so Escape/backdrop dismissal is disabled until Apply settles. */
  onBusyChange?: (busy: boolean) => void
}

function normalizeApplyResult(result: ProviderConfigApplyResult) {
  if ('config' in result) {
    return {
      config: result.config,
      configRevision: result.configRevision,
      keyPersistenceFailure: result.keyPersistenceFailure,
    }
  }
  return {
    config: result,
    configRevision: undefined,
    keyPersistenceFailure: undefined,
  }
}

type Tab = 'models' | 'connections' | 'advanced'
const TABS: readonly Tab[] = ['models', 'connections', 'advanced']

function nextKeyStatesAfterApply(
  current: Readonly<Record<string, ProviderConfigKeyState>>,
  committed: ModelConfig,
  appliedKeys: readonly ProviderConfigApplyKey[],
  removedKeys: readonly string[],
  keyPersistence: 'browser' | 'keychain',
  normalizeBaseUrl?: (provider: ProviderDescriptor['kind'], baseUrl: string | null) => string | null,
): Record<string, ProviderConfigKeyState> {
  const next: Record<string, ProviderConfigKeyState> = {}
  const removed = new Set(removedKeys)
  const applied = new Map(appliedKeys.map((entry) => [entry.connectionId, entry]))
  for (const connection of committed.connections) {
    if (!connection.hasKey) continue
    const newlySaved = applied.get(connection.id)
    if (newlySaved) {
      next[connection.id] = {
        hasKey: true,
        credential: keyPersistence === 'keychain' ? (newlySaved.remember === true ? 'remembered' : 'session') : 'remembered',
        provider: connection.provider,
        baseUrl: connection.baseUrl,
      }
      continue
    }
    if (removed.has(connection.id)) continue
    const existing = current[connection.id]
    if (!existing?.hasKey) continue
    if (existing.provider !== undefined && existing.provider !== connection.provider) continue
    if (existing.baseUrl !== undefined) {
      const same = normalizeBaseUrl
        ? normalizeBaseUrl(connection.provider, existing.baseUrl) === normalizeBaseUrl(connection.provider, connection.baseUrl)
        : existing.baseUrl === connection.baseUrl
      if (!same) continue
    }
    next[connection.id] = { ...existing, baseUrl: connection.baseUrl }
  }
  return next
}

const apiInstanceIds = new WeakMap<ProviderConfigApi, number>()
let nextApiInstanceId = 1

function apiInstanceKey(api: ProviderConfigApi): number {
  let id = apiInstanceIds.get(api)
  if (id === undefined) {
    id = nextApiInstanceId++
    apiInstanceIds.set(api, id)
  }
  return id
}

/**
 * Model Configuration page. When mounted inside `<ProviderConfigApiProvider>` (e.g. Desktop),
 * uses the injected transport without requiring Web `ResearcherSessionContext` or browser storage.
 * On Web Studio, binds the default HTTP + browser-storage transport to the signed-in Researcher Account.
 */
function ProviderConfigPage(props: PageProps) {
  const injectedApi = useContext(ProviderConfigApiContext)
  const researcher = useContext(ResearcherSessionContext)
  const accountId = researcher?.session.account.id ?? null
  const api = useMemo(() => {
    if (injectedApi) return injectedApi
    assertDefaultProviderConfigApiAllowed()
    if (!accountId) throw new Error('Model Configuration needs a signed-in Researcher Account.')
    return createDefaultHttpProviderConfigApi(accountId)
  }, [injectedApi, accountId])
  // M6: Remount editor whenever the active ProviderConfigApi instance changes so no draft, keys,
  // revision, or in-flight Apply state can ever survive across an API scope transition.
  return <ModelConfigurationEditor key={apiInstanceKey(api)} api={api} {...props} />
}

function ModelConfigurationEditor({ api, initialProvider, onClose, initialFocusRef, onBusyChange }: PageProps & { api: ProviderConfigApi }) {
  const accountId = api.scopeId()
  const capabilities = api.capabilities
  const [providers, setProviders] = useState<ProviderDescriptor[]>([])
  const [deployment, setDeployment] = useState<DeploymentModels>({ connections: [], defaultRoute: null })
  // The host's model listings; null until listed, and for good when they cannot be. Neither blocks the editor's
  // render or an edit: a host that reads them apart from `load` fills them in when they arrive.
  // Scoped to the `api` instance that loaded them so swapping `api` while mounted never shows stale listings.
  const [extractionListingState, setExtractionListingState] = useState<{
    api: ProviderConfigApi
    listing: ExtractionModelListing | null
  }>({ api, listing: null })
  const [ingestionListingState, setIngestionListingState] = useState<{
    api: ProviderConfigApi
    listing: IngestionModelListing | null
  }>({ api, listing: null })
  const extractionListing = extractionListingState.api === api ? extractionListingState.listing : null
  const ingestionListing = ingestionListingState.api === api ? ingestionListingState.listing : null
  const [keyStates, setKeyStates] = useState<Record<string, ProviderConfigKeyState>>({})
  const [keychainAvailable, setKeychainAvailable] = useState(true)
  const [configRevision, setConfigRevision] = useState<number | undefined>(undefined)
  const [tab, setTab] = useState<Tab>(initialProvider ? 'connections' : 'models')
  const [selected, setSelected] = useState<string | null>(null)
  // Connections whose saved key is being replaced: their key input shows instead of the saved-key line.
  const [replacing, setReplacing] = useState<ReadonlySet<string>>(new Set())
  // Connections to probe once the state a probe reads (providers, draft, keys) has rendered: on open, after Discard.
  const [probeRequest, setProbeRequest] = useState<{ ids: ReadonlySet<string> } | null>(null)
  const [loading, setLoading] = useState(true)
  const [applying, setApplying] = useState(false)
  // Set by the footer's issue summary until the Advanced tab has focused the first invalid control.
  const [focusIssue, setFocusIssue] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const tabIds = { models: useId(), connections: useId(), advanced: useId() }
  const panelId = useId()
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({})
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const { probes, schedule, refresh: refreshProbe, refreshAll, cancel, dispose } = useProbeLifecycle({
    providers,
    probe: api.probe,
    baseUrlIssue: capabilities?.baseUrlIssue,
    shouldAutoProbe: capabilities?.shouldAutoProbe,
  })
  const editor = useProviderConfigDraft({
    accountId,
    providers,
    scheduleProbe: schedule,
    cancelProbe: cancel,
    disposeProbe: dispose,
    keyStates,
    keyPersistence: capabilities?.keyPersistence ?? 'browser',
    keychainAvailable,
    articleIssue: capabilities?.articleIssue,
    baseUrlIssue: capabilities?.baseUrlIssue,
    normalizeBaseUrl: capabilities?.normalizeBaseUrl,
    serverManagesAddressKeyRemoval: capabilities?.serverManagesAddressKeyRemoval,
  })
  const { draft, saved, keyEdits, keyIssues, baseUrlIssues, dirty, credentialFor } = editor

  function receive(state: ProviderConfigLoadResult): void {
    const allowedKinds = capabilities?.providers
    const filteredProviders = allowedKinds
      ? allowedKinds
          .map((kind) => state.providers.find((provider) => provider.kind === kind))
          .filter((provider): provider is ProviderDescriptor => provider !== undefined)
      : state.providers
    const normalizedConfig: ModelConfig =
      state.ocrModel && !state.config.ingestionModels.ocr
        ? {
            ...state.config,
            ingestionModels: { ...state.config.ingestionModels, ocr: state.ocrModel },
          }
        : state.config
    setKeyStates(state.keyStates)
    setKeychainAvailable(state.keychainAvailable !== false)
    setConfigRevision(state.configRevision)
    const connections = [...state.deployment.connections, ...normalizedConfig.connections]
    const requested = filteredProviders.find(
      ({ kind, transport }) => kind === initialProvider && (transport !== 'cli' || capabilities?.allowCliConnections),
    )
    const fresh = requested && !connections.length ? draftConnection(requested) : undefined
    if (fresh) connections.push(fresh)
    if (requested) setSelected(connections.find(({ provider }) => provider === requested.kind)?.id ?? null)
    editor.initialize(normalizedConfig, state.extractionRoutes, state.pendingKeyRemovals, fresh)
    if (state.pendingKeyRemovals && state.pendingKeyRemovals.length > 0) {
      setError('This browser still could not remove an API key from browser storage. Clear site storage or click Apply again to retry.')
    }
    setProviders(filteredProviders)
    setDeployment(state.deployment)
    // A host that lists its models apart from `load` returns null here; a listing that already arrived stays.
    if (state.extractionListing) setExtractionListingState({ api, listing: state.extractionListing })
    if (state.ingestionListing) setIngestionListingState({ api, listing: state.ingestionListing })
    setProbeRequest({ ids: new Set(connections.map(({ id }) => id)) })
  }

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api
      .load(signal)
      .then((loaded) => {
        if (!signal.aborted) receive(loaded)
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return
        setError(apiErrorText(cause))
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
    // The editor renders without waiting for these. A listing that fails stays null: its step keeps the host's
    // defaults and any saved choice.
    void api.readExtractionListing?.(signal).then(
      (listing) => {
        if (!signal.aborted && listing) setExtractionListingState({ api, listing })
      },
      () => {},
    )
    void api.readIngestionListing?.(signal).then(
      (listing) => {
        if (!signal.aborted && listing) setIngestionListingState({ api, listing })
      },
      () => {},
    )
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot mount load; deliberately not re-run when draft helpers change identity
  }, [api])

  // Each eligible connection is probed once, now, with exactly the credential it may carry: none for a deployment or
  // keyless connection, a typed key or stored-key reference for one with `hasKey`, and not at all without a key.
  useEffect(() => {
    if (!probeRequest || !draft) return
    refreshAll(
      [...deployment.connections, ...draft.connections]
        .filter(({ id }) => probeRequest.ids.has(id))
        .map((connection) => ({ connection, credential: credentialFor(connection) })),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request; it reads the state rendered with it
  }, [probeRequest])

  const onBusyChangeRef = useRef(onBusyChange)
  useEffect(() => {
    onBusyChangeRef.current = onBusyChange
  })
  useEffect(() => {
    onBusyChangeRef.current?.(applying)
  }, [applying])
  useEffect(() => () => {
    onBusyChangeRef.current?.(false)
  }, [])

  const handleProviderRuntimeEvent = (provider: ProviderKind, action: 'refresh' | 'invalidate' = 'refresh'): void => {
    if (!draft) return
    for (const connection of [...deployment.connections, ...draft.connections]) {
      if (connection.provider === provider) {
        if (action === 'invalidate') cancel(connection.id)
        else refreshProbe(connection, credentialFor(connection))
      }
    }
  }
  const handleProviderRuntimeEventRef = useRef(handleProviderRuntimeEvent)
  useEffect(() => {
    handleProviderRuntimeEventRef.current = handleProviderRuntimeEvent
  })

  useEffect(() => {
    const subscribe = capabilities?.subscribeProviderRuntimeRefresh
    if (!subscribe) return
    return subscribe((provider, action) => {
      handleProviderRuntimeEventRef.current(provider, action ?? 'refresh')
    })
  }, [capabilities?.subscribeProviderRuntimeRefresh])

  async function apply(): Promise<void> {
    if (!draft || applying) return
    setApplying(true)
    setError(null)
    try {
      const { keys, removedKeys, retryRemovedKeys } = editor.buildApplyKeys(draft)
      const retryOnly =
        !editor.hasDraftChanges && keys.length === 0 && removedKeys.length === 0 && retryRemovedKeys.length > 0
      const useRouteMode = capabilities?.extractionRouteMode === 'connections'
      const rawResult = await api.apply({
        config: draft,
        keys,
        removedKeys,
        ...(retryRemovedKeys.length > 0 ? { retryRemovedKeys } : {}),
        ...(retryOnly ? { retryOnly: true } : {}),
        ocrModel: draft.ingestionModels.ocr ?? null,
        ...(useRouteMode ? { extractionRoutes: editor.extractionRoutes } : {}),
        ...(configRevision !== undefined ? { expectedConfigRevision: configRevision } : {}),
      })
      if (!mountedRef.current) return
      const { config: committed, configRevision: nextRevision, keyPersistenceFailure } = normalizeApplyResult(rawResult)
      if (nextRevision !== undefined) setConfigRevision(nextRevision)
      const failedSaveSet = new Set(keyPersistenceFailure?.failedSaves ?? [])
      const persistedKeys =
        failedSaveSet.size > 0 ? keys.filter((entry) => !failedSaveSet.has(entry.connectionId)) : keys
      setKeyStates((current) =>
        api.readKeyStates
          ? api.readKeyStates()
          : nextKeyStatesAfterApply(
              current,
              committed,
              persistedKeys,
              removedKeys,
              api.capabilities?.keyPersistence ?? 'browser',
              capabilities?.normalizeBaseUrl,
            ),
      )
      editor.commit(committed, {
        managedKeys: true,
        ...(useRouteMode ? { extractionRoutes: editor.extractionRoutes } : {}),
        ...(keyPersistenceFailure
          ? {
              retainKeySaves: new Set(keyPersistenceFailure.failedSaves),
              retainKeyRemovals: new Set(keyPersistenceFailure.failedRemoves),
            }
          : {}),
      })
      if (keyPersistenceFailure) {
        setReplacing(new Set(keyPersistenceFailure.failedSaves))
        setError(keyPersistenceFailure.message)
      } else {
        setReplacing(new Set())
      }
      if (capabilities?.shouldAutoProbe) {
        const previousById = new Map((saved?.connections ?? []).map((connection) => [connection.id, connection]))
        const keyedIds = new Set(keys.map(({ connectionId }) => connectionId))
        const removedSet = new Set(removedKeys)
        const refreshIds = committed.connections
          .filter((connection) => {
            const before = previousById.get(connection.id)
            const currentProbe = probes[connection.id]
            return (
              !before ||
              probesDiffer(before, connection) ||
              keyedIds.has(connection.id) ||
              removedSet.has(connection.id) ||
              !currentProbe ||
              currentProbe.phase === 'idle'
            )
          })
          .map(({ id }) => id)
        if (refreshIds.length > 0) {
          setProbeRequest({ ids: new Set(refreshIds) })
        }
      }
    } catch (cause) {
      if (!mountedRef.current) return
      if (api.readKeyStates) setKeyStates(api.readKeyStates())
      setError(apiErrorText(cause))
    } finally {
      if (mountedRef.current) setApplying(false)
    }
  }

  /** Back to the saved configuration. A connection is probed again as saved only when the draft changed what a probe
   *  of it does (its address, `hasKey`, a key, or its removal); a rename alone is not. */
  function discard(): void {
    if (!draft || !saved) return
    const drafted = new Map(draft.connections.map((connection) => [connection.id, connection]))
    for (const { id } of draft.connections) if (!saved.connections.some((connection) => connection.id === id)) dispose(id)
    const changed = saved.connections.filter((connection) => {
      const before = drafted.get(connection.id)
      return !before || Object.hasOwn(keyEdits, connection.id) || probesDiffer(before, connection)
    })
    editor.discard()
    setReplacing(new Set())
    if (editor.pendingKeyRemovals.size === 0) setError(null)
    if (changed.length > 0) setProbeRequest({ ids: new Set(changed.map(({ id }) => id)) })
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const next = TABS[(TABS.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]
    setTab(next)
    tabRefs.current[next]?.focus()
  }

  if (loading) {
    return <div className="mx-auto max-w-4xl rounded-2xl border border-line bg-surface p-6 text-sm text-ink-muted">Loading model configuration…</div>
  }
  if (!draft) {
    return (
      <div className="mx-auto max-w-4xl rounded-2xl border border-danger/40 bg-surface p-6">
        <p className="text-sm font-semibold text-danger">Model configuration could not be loaded.</p>
        {error && <p role="alert" className="mt-2 font-mono text-xs whitespace-pre-line text-danger [overflow-wrap:anywhere]">{error}</p>}
        <div className="mt-3 flex gap-2">
          <Button ref={initialFocusRef} autoFocus variant="secondary" size="sm" onClick={onClose}>Close</Button>
        </div>
      </div>
    )
  }

  const routable = [...deployment.connections, ...draft.connections]
  const current = routable.find(({ id }) => id === selected) ?? routable[0] ?? null
  const blocked =
    Object.keys(keyIssues).length > 0 ||
    Object.keys(baseUrlIssues).length > 0 ||
    editor.settingsIssues.length > 0

  return (
    <fieldset disabled={applying} className="model-configuration mx-auto flex min-w-0 max-w-4xl flex-col rounded-2xl border border-line bg-surface shadow-page">
      {/* Below `sm` the three tabs take their own row under the title and close button, so nothing scrolls sideways. */}
      <header className="flex flex-wrap items-center gap-x-4 rounded-t-2xl border-b border-line bg-surface px-5 pt-3">
        <h2 className="mr-auto pb-3 text-[13px] font-bold text-ink sm:mr-0">Model Configuration</h2>
        <div role="tablist" aria-label="Model Configuration" className="order-last flex w-full gap-4 self-end sm:order-none sm:w-auto sm:flex-1">
          {TABS.map((key) => (
            <button
              key={key}
              ref={(element) => {
                tabRefs.current[key] = element
              }}
              id={tabIds[key]}
              role="tab"
              type="button"
              aria-selected={tab === key}
              aria-controls={panelId}
              tabIndex={tab === key ? 0 : -1}
              onClick={() => setTab(key)}
              onKeyDown={onTabKeyDown}
              className={`-mb-px border-b-2 pb-2.5 text-[12px] font-semibold transition-colors ${
                tab === key ? 'border-accent text-accent' : 'border-transparent text-ink-faint hover:text-ink'
              }`}
            >
              {key === 'models' ? 'Models' : key === 'connections' ? `Connections · ${routable.length}` : 'Advanced'}
            </button>
          ))}
        </div>
        <button
          ref={initialFocusRef}
          autoFocus
          type="button"
          disabled={applying}
          onClick={() => {
            if (!applying) onClose()
          }}
          aria-label="Close Model Configuration"
          className="pb-3 text-lg text-ink-faint hover:text-ink disabled:opacity-40"
        >
          ×
        </button>
      </header>

      {error && (
        <p role="alert" className="mx-5 mt-4 rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 font-mono text-xs whitespace-pre-line text-danger [overflow-wrap:anywhere]">
          {error}
        </p>
      )}

      <div role="tabpanel" id={panelId} aria-labelledby={tabIds[tab]} className="min-h-0 flex-1 bg-surface-muted/60">
        {tab === 'models' ? (
          <ModelsTab
            draft={draft}
            deployment={deployment}
            descriptor={editor.descriptor}
            probes={probes}
            extractionListing={extractionListing}
            ingestionListing={ingestionListing}
            assign={editor.assign}
            setExtractionModel={editor.setExtractionModel}
            setIngestionModel={editor.setIngestionModel}
            extractionModelCopy={capabilities?.extractionModelCopy}
            ingestionSourceCopy={capabilities?.ingestionSourceCopy}
            localIngestion={capabilities?.localIngestion}
            extractionRouteMode={capabilities?.extractionRouteMode}
            extractionRoutes={editor.extractionRoutes}
            setExtractionRoute={editor.setExtractionRoute}
          />
        ) : tab === 'advanced' ? (
          <AdvancedTab
            draft={draft}
            saved={saved ?? draft}
            editor={editor}
            focusIssue={focusIssue}
            onIssueFocused={() => setFocusIssue(false)}
            articleIssue={capabilities?.articleIssue}
            extractionModelCopy={capabilities?.extractionModelCopy}
            extractionListing={extractionListing}
            extractionRoutes={capabilities?.extractionRouteMode === 'connections' ? editor.extractionRoutes : undefined}
          />
        ) : (
          <ConnectionsTab
            accountId={accountId}
            draft={draft}
            deployment={deployment}
            providers={providers}
            probes={probes}
            editor={editor}
            replacing={replacing}
            onReplacing={(id, on) =>
              setReplacing((ids) => {
                const next = new Set(ids)
                if (on) next.add(id)
                else next.delete(id)
                return next
              })
            }
            selected={current}
            onSelect={setSelected}
            keyPersistence={capabilities?.keyPersistence ?? 'browser'}
            keychainAvailable={keychainAvailable}
            renderProviderRuntime={capabilities?.renderProviderRuntime}
            allowCliConnections={capabilities?.allowCliConnections}
            onCheckConnection={
              capabilities?.shouldAutoProbe
                ? (connection) => refreshProbe(connection, credentialFor(connection))
                : undefined
            }
            onRefreshModels={(connection) => {
              if (isCliProvider(connection.provider)) {
                handleProviderRuntimeEvent(connection.provider, 'refresh')
              } else {
                refreshProbe(connection, credentialFor(connection))
              }
            }}
          />
        )}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-3 rounded-b-2xl border-t border-line bg-surface px-5 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-compact text-ink-faint">{dirty ? 'Unsaved changes' : 'Everything saved'}</span>
          {editor.settingsIssues.length > 0 && (
            <button
              type="button"
              className="text-compact font-semibold text-danger underline"
              onClick={() => {
                setTab('advanced')
                setFocusIssue(true)
              }}
            >
              {editor.settingsIssues.length === 1 ? '1 issue blocks Apply' : `${editor.settingsIssues.length} issues block Apply`}
            </button>
          )}
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="md" disabled={!editor.hasDraftChanges} onClick={discard}>Discard</Button>
          <Button variant="positive" size="md" disabled={applying || !dirty || blocked} onClick={() => void apply()}>
            {applying ? 'Applying…' : 'Apply'}
          </Button>
        </div>
      </footer>
    </fieldset>
  )
}

export default ProviderConfigPage
