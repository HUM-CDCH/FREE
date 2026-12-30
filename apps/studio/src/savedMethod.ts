import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { activeMethod, type ExtractionMethodIntent } from 'extraction/extraction-method'
import type { ExtractionStrategy } from '../shared/extraction.contract'
import type { DeploymentModels, ModelConfig } from '../shared/modelConfig.contract'
import { assertDefaultBatchApiAllowed, BatchApiContext } from './batchApi'
import { apiErrorText, getModelConfig, onModelConfigSaved } from './providerConfig/providerConfig.data'

/** The account's saved configuration used by a start view. */
export type SavedMethodSource = Readonly<{ config: ModelConfig; deployment?: DeploymentModels }>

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
  return { state, refresh }
}
