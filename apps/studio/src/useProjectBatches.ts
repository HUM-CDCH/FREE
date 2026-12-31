import { useEffect, useMemo, useRef, useState } from 'react'
import { reviewableMember, type BatchExtraction } from '../shared/batchExtraction.contract'
import { useBatchApi, type BatchApi, type ProjectExtractionsResponse } from './batchApi'
import type { ProjectGuideInput } from './chatGuide'
import { batchStoppable, batchWorking } from './stopBatchExtraction'
import { projectLatest } from './projectContexts/batchExtractions'
import { guidedWorkflow } from './projectContexts/guidedWorkflow'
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
  pinnedBatchId?: string | null,
  extractionSchemaId?: string | null,
): { batches: readonly BatchExtraction[] | null; latest: ProjectGuideInput['latest'] } {
  const read = useProjectExtractions({
    api: useBatchApi(), projectContextId, revision: summary, runningBatch: Boolean(summary?.runningBatch), refreshSummary,
    pinnedBatchId, extractionSchemaId,
  })
  return { batches: read?.batchExtractions ?? null, latest: read ? projectLatest(read) : null }
}

type GuideApi = Pick<BatchApi, 'listProjectExtractions' | 'readBatchHistory'>
type GuideQuery = {
  pinnedBatchId?: string | null
  extractionSchemaId?: string | null
  runningBatch: boolean
  // A pilot awaiting its first review can belong to an earlier revision.
  review?: 'template' | { revisionId: string }
}

function onlyRound(waiting: ReadonlyMap<string, string | null>): string | null {
  let round: string | null = null
  for (const id of waiting.values()) {
    if (!id || (round && round !== id)) return null
    round = id
  }
  return round
}

/** A document can be opened from any round. Read that exact round, even
 * after it leaves the first page. Without a pin, find the active round
 * or the pilot awaiting review for the selected template. */
async function guideBatches(
  api: GuideApi,
  projectContextId: string,
  signal: AbortSignal,
  { pinnedBatchId, extractionSchemaId, runningBatch, review }: GuideQuery,
): Promise<ProjectExtractionsResponse> {
  const read = await api.listProjectExtractions(projectContextId, signal)
  const rows = read.batchExtractions
  signal.throwIfAborted()
  const include = (batch?: BatchExtraction) => batch
    ? { ...read, batchExtractions: [...rows, batch] } : read
  const byId = async (id: string) => {
    const [linked] = await api.readBatchHistory(projectContextId, { batchExtractionId: id }, signal)
    return linked?.projectContextId === projectContextId && linked.batchExtractionId === id ? linked : undefined
  }
  if (pinnedBatchId) {
    if (rows.some(batch => batch.batchExtractionId === pinnedBatchId)) return read
    return include(await byId(pinnedBatchId))
  }
  if (!extractionSchemaId || rows.length < 50 || (!runningBatch && !review)) return read
  // Newest includes stopped and failed members with saved values that
  // are absent from latestExtractions. A completed Catalog member, on
  // the other hand, may have no records to review. Check the actual member.
  const waiting = new Map<string, string | null>()
  if (review) {
    for (const id of read.newestExtractionIds) waiting.set(id, null)
    for (const run of read.latestExtractions) {
      if (!waiting.has(run.extractionId)) continue
      if (run.batchExtractionId && !run.review && (review === 'template' || run.schemaRevisionId === review.revisionId))
        waiting.set(run.extractionId, run.batchExtractionId)
      else waiting.delete(run.extractionId)
    }
  }
  const matches = (batch: BatchExtraction) => batch.projectContextId === projectContextId &&
    batch.extractionSchemaId === extractionSchemaId && (runningBatch ? batchStoppable(batch)
      : (review === 'template' || batch.schemaRevisionId === review?.revisionId) && batch.members.some(member =>
        reviewableMember(member) && !member.currentReview && waiting.has(member.extractionId)))
  // Older servers omit the id. The first held batch is the fallback
  // only if no later page contains work on this template.
  let held: BatchExtraction | undefined
  const preferred = (batch: BatchExtraction) => {
    if (!matches(batch)) return false
    if (!runningBatch || batchWorking(batch)) return true
    held ??= batch
    return false
  }
  if (rows.some(preferred)) return read
  let page = rows
  const visited = new Set<string>()
  while (page.length === 50) {
    signal.throwIfAborted()
    if (review) {
      for (const batch of page)
        for (const member of batch.members) waiting.delete(member.extractionId)
      if (!waiting.size) return read
      // An exact lookup is safe only when every remaining member belongs
      // to that round. Otherwise preserve the server's admission order.
      const id = onlyRound(waiting)
      if (id) {
        const pilot = await byId(id)
        return include(pilot && matches(pilot) ? pilot : undefined)
      }
    }
    const beforeBatchExtractionId = page.at(-1)!.batchExtractionId
    if (visited.has(beforeBatchExtractionId)) break
    visited.add(beforeBatchExtractionId)
    page = await api.readBatchHistory(projectContextId, { beforeBatchExtractionId }, signal)
    const match = page.find(preferred)
    if (match) return include(match)
  }
  return held && !rows.includes(held) ? include(held) : read
}

/** The native host supplies its IPC adapter explicitly. A missing adapter never
 * falls back to HTTP. Results from a previous project cannot advance the guide. */
export function useProjectExtractions({
  api, projectContextId, revision, runningBatch, refreshSummary, pinnedBatchId: explicitBatchId, extractionSchemaId,
  summary = typeof revision === 'string' ? null : revision,
}: {
  api: GuideApi | null
  pinnedBatchId?: string | null
  extractionSchemaId?: string | null
  projectContextId: string | null
  revision: ProjectContextActivitySummary | string | null
  summary?: Omit<ProjectContextActivitySummary, 'lastActivityAt'> | null
  runningBatch: boolean
  refreshSummary?: () => void
}): ProjectExtractionsResponse | null {
  // A new batch may have no results yet. Invalidate the previous read by
  // identity, reserving the count fallback for servers without summary ids.
  const pinnedBatchId = explicitBatchId ?? summary?.runningBatch?.batchExtractionId
  const admissionCount = runningBatch && !pinnedBatchId ? summary?.extractionCount : undefined
  const next = summary && !runningBatch && !pinnedBatchId ? guidedWorkflow(summary).next : null
  const reviewTemplate = next?.step === 'pilot' && next.action === 'review'
  const reviewRevision = next?.step === 'pilot' || next?.step === 'approve' ? summary?.currentSchemaRevisionId : null
  const scope = useMemo(() => ({
    api, projectContextId, pinnedBatchId, extractionSchemaId, runningBatch, admissionCount,
    review: reviewTemplate ? 'template' as const : reviewRevision ? { revisionId: reviewRevision } : undefined,
  }), [api, projectContextId, pinnedBatchId, extractionSchemaId, runningBatch, admissionCount, reviewTemplate, reviewRevision])
  const [state, setState] = useState<{ scope: typeof scope; read: ProjectExtractionsResponse } | null>(null)
  const reload = useRef<(() => void) | null>(null)

  useEffect(() => {
    const { api, projectContextId } = scope
    if (!api || !projectContextId) return
    const controller = new AbortController()
    // A slow second page may take longer than a poll interval. Finish the
    // current read and combine intervening refreshes into one follow-up.
    let pending = false
    let again = false
    const request = () => {
      if (pending) {
        again = true
        return
      }
      pending = true
      void guideBatches(api, projectContextId, controller.signal, scope)
        .then(read => { if (!controller.signal.aborted) setState({ scope, read }) })
        .catch(() => {})
        .finally(() => {
          pending = false
          if (again && !controller.signal.aborted) {
            again = false
            request()
          }
        })
    }
    reload.current = request
    return () => {
      controller.abort()
      reload.current = null
    }
  }, [scope])
  useEffect(() => { reload.current?.() }, [scope, revision])

  const read = state?.scope === scope ? state.read : null
  const active = Boolean(api && projectContextId && (runningBatch || read?.batchExtractions.some(running)))
  const refresh = useRef(refreshSummary)
  useEffect(() => { refresh.current = refreshSummary })
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      reload.current?.()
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
