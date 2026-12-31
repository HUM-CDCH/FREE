import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import { useBatchApi } from '../batchApi'
import { defaultBatchComparePair } from '../batchComparison'
import { useDurableApi } from '../durableApi'
import { BatchCompareCoordinator } from './BatchCompareCoordinator'
import BatchCompareView, { type BatchCompareDocumentContext } from './BatchCompareView'
import { loadBatchComparison, type BatchComparePair } from './loadBatchComparison'

export type BatchCompareScreenProps = {
  projectContextId: string
  batches: readonly BatchExtraction[]
  linkedBatchIds?: readonly string[]
  initialBaselineId?: string | null
  initialTargetId?: string | null
  documentName: (id: string) => string
  onBack: () => void
  onCompareChange?: (baselineId: string, targetId: string) => void
  onCompareDocument: (
    documentId: string,
    baselineId: string,
    targetId: string,
    context?: BatchCompareDocumentContext,
  ) => void
  load?: typeof loadBatchComparison
}

/** Connect the router's ordered pair and the single compare operation to the view. */
export default function BatchCompareScreen({
  projectContextId, batches, linkedBatchIds, initialBaselineId, initialTargetId, documentName,
  onBack, onCompareChange, onCompareDocument, load,
}: BatchCompareScreenProps) {
  const batchApi = useBatchApi()
  const durableApi = useDurableApi()
  const [coordinator] = useState(
    () =>
      new BatchCompareCoordinator(
        load ??
          ((pair, signal) =>
            loadBatchComparison(pair, signal, {
              batchApi,
              durableApi,
            })),
      ),
  )
  const state = useSyncExternalStore(coordinator.subscribe, coordinator.getSnapshot)
  const defaults = useMemo(() => defaultBatchComparePair(batches, initialTargetId), [batches, initialTargetId])
  const baseline = batches.find((batch) => batch.batchExtractionId === initialBaselineId) ?? defaults.baseline
  const target = batches.find((batch) => batch.batchExtractionId === initialTargetId) ?? defaults.target

  const matchesRoute = (pair: BatchComparePair) =>
    pair.projectContextId === projectContextId &&
    pair.baseline.batchExtractionId === baseline?.batchExtractionId &&
    pair.target.batchExtractionId === target?.batchExtractionId
  const invalidateOldRoute = useEffectEvent(() => {
    const current = coordinator.getSnapshot()
    if (current.status !== 'idle' && !matchesRoute(current.pair)) coordinator.close()
  })
  const syncRoute = useEffectEvent(() => {
    if (baseline && target && coordinator.getSnapshot().status === 'idle') {
      coordinator.reload({ projectContextId, baseline, target, documentName })
    }
  })
  useLayoutEffect(() => coordinator.close, [coordinator])
  useLayoutEffect(() => { invalidateOldRoute() }, [coordinator, projectContextId, baseline?.batchExtractionId, target?.batchExtractionId])
  useEffect(() => { syncRoute() }, [coordinator, projectContextId, baseline?.batchExtractionId, target?.batchExtractionId])

  const ready = state.status === 'ready' && matchesRoute(state.pair) ? state : null

  return (
    <BatchCompareView
      batches={batches}
      linkedBatchIds={linkedBatchIds}
      baseline={baseline}
      target={target}
      capturedPair={ready?.pair}
      comparison={ready?.comparison ?? null}
      loading={state.status === 'loading' && matchesRoute(state.pair)}
      error={state.status === 'error' && matchesRoute(state.pair) ? state.message : null}
      onPairChange={(baselineId, targetId) => {
        const earlier = batches.find((batch) => batch.batchExtractionId === baselineId)
        const later = batches.find((batch) => batch.batchExtractionId === targetId)
        if (!earlier || !later) return
        if (baselineId === baseline?.batchExtractionId && targetId === target?.batchExtractionId) return
        coordinator.reload({ projectContextId, baseline: earlier, target: later, documentName })
        onCompareChange?.(baselineId, targetId)
      }}
      onReload={() => {
        if (baseline && target) coordinator.reload({ projectContextId, baseline, target, documentName })
      }}
      onBack={() => {
        coordinator.close()
        onBack()
      }}
      onCompareDocument={(...args) => {
        coordinator.close()
        onCompareDocument(...args)
      }}
      onExport={async (selection) => {
        if (!ready || !coordinator.isCurrent(ready)) return
        await batchApi.exportBatchCompare({
          ...selection,
          baseline: ready.pair.baseline,
          target: ready.pair.target,
          canDownload: () => coordinator.isCurrent(ready),
        })
      }}
    />
  )
}
