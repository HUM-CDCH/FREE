import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { activeMethod, type ExtractionMethodIntent } from 'extraction/extraction-method'
import type { ExtractionModelListing, ExtractionStrategy } from '../shared/extraction.contract'
import type { ModelConfig } from '../shared/modelConfig.contract'
import { assertDefaultBatchApiAllowed, BatchApiContext, defaultHttpBatchApi } from './batchApi'
import { defaultHttpProviderConfigApi, ProviderConfigApiContext } from './providerConfigApi'
import { apiErrorText, getModelConfig, onModelConfigSaved } from './providerConfig/providerConfig.data'

/** The account's saved configuration used by a start view. */
export type SavedMethodSource = Readonly<{ config: ModelConfig; listing?: ExtractionModelListing }>

/** The saved method a start view shows and submits: the same function admission compares it with. */
export function savedMethodFor(saved: SavedMethodSource, strategy: ExtractionStrategy): ExtractionMethodIntent {
  const { config } = saved
  return activeMethod(config.extractionModels, config.extractionSettings, strategy)
}

export type SavedMethodState =
  | { status: 'loading' }
  | ({ status: 'ready' } & SavedMethodSource)
  | { status: 'error'; message: string }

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
  const refresh = useCallback(async () => {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setState({ status: 'loading' })
    try {
      const ready = batchApi
        ? await batchApi.readSavedMethod(controller.signal)
        : (assertDefaultBatchApiAllowed(), { config: (await getModelConfig(controller.signal)).config })
      if (controller.signal.aborted) return null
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
      setState({ status: 'ready', config })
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
