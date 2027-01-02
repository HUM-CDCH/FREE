import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { activeMethod, type ExtractionMethodIntent } from 'extraction/extraction-method'
import type { ExtractionModelListing, ExtractionStrategy } from '../shared/extraction.contract'
import type { DeploymentModels, ModelConfig } from '../shared/modelConfig.contract'
import { assertDefaultBatchApiAllowed, BatchApiContext, defaultHttpBatchApi, type BatchExtractionRecipients } from './batchApi'
import { defaultHttpProviderConfigApi, ProviderConfigApiContext } from './providerConfigApi'
import { apiErrorText, getModelConfig, onModelConfigSaved } from './providerConfig/providerConfig.data'

/** The account's saved configuration used by a start view. */
export type SavedMethodSource = Readonly<{ config: ModelConfig; deployment?: DeploymentModels; listing?: ExtractionModelListing }>

/** The saved method a start view shows and submits: the same function admission compares it with. */
export function savedMethodFor(saved: SavedMethodSource, strategy: ExtractionStrategy): ExtractionMethodIntent {
  const { config } = saved
  return activeMethod(config.extractionModels, config.extractionSettings, strategy)
}

export type SavedMethodState =
  | { status: 'loading' }
  | ({ status: 'ready' } & SavedMethodSource)
  | { status: 'error'; message: string }

/** Hold the displayed recipients through saves and confirmation. A host may also have
 * fresher assignments than the last render when an IPC request is about to leave. */
export function useBatchDestinations(saved: SavedMethodState, displayed?: BatchExtractionRecipients) {
  const api = useContext(BatchApiContext)
  const recipients = displayed ?? api?.getExtractionRecipients?.()
  const models = saved.status === 'ready' ? saved.config.extractionModels : null
  const binding = recipients?.binding ?? (models ? JSON.stringify([models.fields, models.reasoning]) : null)
  const generation = useRef(0)
  useLayoutEffect(() => {
    return () => { generation.current += 1 }
  }, [binding])
  function pin() {
    const atClick = generation.current
    return () => {
      if (atClick !== generation.current || (api?.getExtractionRecipients && api.getExtractionRecipients().binding !== binding))
        throw new Error('The extraction models changed. Review the destinations and start again.')
    }
  }
  return { label: recipients?.label, unavailableReason: recipients?.unavailableReason, pin }
}

/** The signed-in account's saved configuration for a start view, read on mount and on `refresh()`. Keys are never
 *  part of it. */
export function useSavedMethod(): { state: SavedMethodState; refresh: () => Promise<SavedMethodSource | null> } {
  const batchApi = useContext(BatchApiContext)
  const host = useContext(ProviderConfigApiContext)
  // Model names are display metadata. Never wait for discovery to admit a saved selection,
  // and never use the web listing when an embedded host supplies its own connections.
  const reader = host ?? (!batchApi || batchApi === defaultHttpBatchApi ? defaultHttpProviderConfigApi : null)
  const [discovery, setDiscovery] = useState<{ reader: typeof reader, listing: ExtractionModelListing }>()
  useEffect(() => {
    if (!reader?.readExtractionListing) return
    const controller = new AbortController()
    void reader.readExtractionListing(controller.signal).then(listing => {
      if (listing && !controller.signal.aborted) setDiscovery({ reader, listing })
    }).catch(() => {}) // The saved keys and role defaults remain available offline.
    return () => controller.abort()
  }, [reader])
  const [state, setState] = useState<SavedMethodState>({ status: 'loading' })
  const current = useRef<AbortController | null>(null)
  const deployment = useRef<DeploymentModels | undefined>(undefined)
  const refresh = useCallback(async () => {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setState({ status: 'loading' })
    try {
      const { config, deployment: defaults } = batchApi
        ? await batchApi.readSavedMethod(controller.signal)
        : (assertDefaultBatchApiAllowed(), await getModelConfig(controller.signal))
      if (controller.signal.aborted) return null
      deployment.current = defaults?.defaultRoute || defaults?.connections.length ? defaults : undefined
      const ready = { config, ...(deployment.current ? { deployment: deployment.current } : {}) }
      setState({ status: 'ready', ...ready })
      return ready
    } catch (cause) {
      if (!controller.signal.aborted) setState({ status: 'error', message: apiErrorText(cause) })
      return null
    }
  }, [batchApi])
  // An Apply in this page is the saved document: it replaces any read still in flight.
  useEffect(() => {
    const onSaved = (config: ModelConfig) => {
      current.current?.abort()
      setState({ status: 'ready', config, ...(deployment.current ? { deployment: deployment.current } : {}) })
    }
    if (batchApi) {
      return batchApi.subscribeSavedMethod?.(onSaved)
    }
    assertDefaultBatchApiAllowed()
    return onModelConfigSaved(onSaved)
  }, [batchApi])
  useEffect(() => {
    let mounted = true
    // Deferred so the effect body itself schedules no state update; an unmount before then reads nothing.
    void Promise.resolve().then(() => (mounted ? refresh() : null))
    return () => {
      mounted = false
      current.current?.abort()
    }
  }, [refresh])
  if (state.status === 'ready' && discovery?.reader === reader)
    return { state: { ...state, listing: discovery.listing }, refresh }
  return { state, refresh }
}
