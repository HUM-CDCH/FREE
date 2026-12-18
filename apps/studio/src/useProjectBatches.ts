import { useEffect, useRef, useState } from 'react'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import { useBatchApi, type BatchApi, type ProjectExtractionsResponse } from './batchApi'
import type { ProjectGuideInput } from './chatGuide'
import { projectLatest } from './projectContexts/batchExtractions'
import type { ProjectContextActivitySummary } from './projectContexts/transport'

/** How often a running Batch Extraction, and the project's summary that follows it, are read again. */
export const PROJECT_BATCH_POLL_MS = 4000

const running = (batch: BatchExtraction) => batch.executionStatus === 'QUEUED' || batch.executionStatus === 'RUNNING'

/**
 * The project's Batch Extractions, with each document's latest Extraction, for the chat's project steps, read again
 * whenever the project's summary changes.
 * While one runs, both are read again every few seconds, so its progress and the phase its end moves to reach the
 * chat. Null until the first read answers; a failed read keeps what was read before.
 */
export function useProjectBatches(
  projectContextId: string | null,
  summary: ProjectContextActivitySummary | null,
  refreshSummary?: () => void,
): { batches: readonly BatchExtraction[] | null; latest: ProjectGuideInput['latest'] } {
  const read = useProjectExtractions({
    api: useBatchApi(), projectContextId, revision: summary, runningBatch: Boolean(summary?.runningBatch), refreshSummary,
  })
  return { batches: read?.batchExtractions ?? null, latest: read ? projectLatest(read) : null }
}

/** The native host supplies its IPC adapter explicitly. A missing adapter never
 * falls back to HTTP. Results from a previous project cannot advance the guide. */
export function useProjectExtractions({
  api, projectContextId, revision, runningBatch, refreshSummary,
}: {
  api: Pick<BatchApi, 'listProjectExtractions'> | null
  projectContextId: string | null
  revision: ProjectContextActivitySummary | string | null
  runningBatch: boolean
  refreshSummary?: () => void
}): ProjectExtractionsResponse | null {
  const [state, setState] = useState<{ projectContextId: string; read: ProjectExtractionsResponse } | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!api || !projectContextId) return
    const controller = new AbortController()
    api.listProjectExtractions(projectContextId, controller.signal)
      .then(read => { if (!controller.signal.aborted) setState({ projectContextId, read }) })
      .catch(() => {})
    return () => controller.abort()
  }, [api, projectContextId, revision, runningBatch, tick])

  const read = api && projectContextId && state?.projectContextId === projectContextId ? state.read : null
  const active = Boolean(api && projectContextId && (runningBatch || read?.batchExtractions.some(running)))
  const refresh = useRef(refreshSummary)
  useEffect(() => { refresh.current = refreshSummary })
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      setTick((value) => value + 1)
      refresh.current?.()
    }, PROJECT_BATCH_POLL_MS)
    // Its end moves the project's phase: read the summary once more.
    return () => {
      clearInterval(timer)
      refresh.current?.()
    }
  }, [active])
  return read
}
