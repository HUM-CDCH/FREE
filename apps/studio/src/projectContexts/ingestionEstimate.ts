import { useEffect, useState } from 'react'
import type {
  BatchExtraction,
  BatchExtractionEstimateResponse,
  BatchExtractionLiveEstimate,
} from '../../shared/batchExtraction.contract'
import type { SourceIngestion } from '../../shared/sourceDocumentIngestion.contract'
import type { ProjectContextActivitySummary } from './transport'

type LiveIngestion = Extract<SourceIngestion, { status: 'queued' | 'parsing' }>

/** "less than a minute", "about 7 min", "about 1 h 20 min": rounded up, so the wait is never understated. */
export function formatWait(ms: number): string {
  if (ms < 60_000) return 'less than a minute'
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return `about ${minutes} min`
  const rest = minutes % 60
  return `about ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`
}

/** The time a live ingestion still expects to take, or null when Studio has no estimate. */
export function remainingMs(ingestion: LiveIngestion, nowMs: number): number | null {
  return ingestion.estimatedCompletionAt === undefined
    ? null
    : Date.parse(ingestion.estimatedCompletionAt) - nowMs
}

/** A live ingestion's status line, e.g. "Parsing · 42 pages · about 6 min left". */
export function liveIngestionLabel(ingestion: LiveIngestion, nowMs: number): string {
  const parts: string[] = []
  if (ingestion.pageCount !== undefined)
    parts.push(`${ingestion.pageCount} page${ingestion.pageCount === 1 ? '' : 's'}`)
  const remaining = remainingMs(ingestion, nowMs)
  if (remaining !== null)
    parts.push(remaining > 0
      ? ingestion.status === 'parsing' ? `${formatWait(remaining)} left` : `done in ${formatWait(remaining)}`
      : 'taking longer than estimated')
  if (ingestion.status === 'queued') return ['Queued', ...parts].join(' · ')
  return parts.length ? ['Parsing', ...parts].join(' · ') : 'Parsing…'
}

/** The clock, re-read every `intervalMs` while `active`, so an estimate counts down between listings. */
export function useNow(active: boolean, intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const tick = () => setNow(Date.now())
    // The page may have idled since the last reading: catch up at once, then count down.
    const first = window.setTimeout(tick, 0)
    const timer = window.setInterval(tick, intervalMs)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [active, intervalMs])
  return now
}

/**
 * The one line above the list while documents are parsing, e.g. "About 12 min left". The lanes convert side by side
 * and each estimate already waits behind its lane, so the whole set is done at the latest one, not at their sum. A
 * document without an estimate makes it a lower bound. Null when nothing is parsing or nothing has an estimate.
 */
export function parsingSummary(rows: readonly SourceIngestion[], nowMs: number): string | null {
  const live = rows.filter((row): row is LiveIngestion => row.status === 'queued' || row.status === 'parsing')
  const estimated = live.flatMap((row) => row.estimatedCompletionAt === undefined ? [] : [Date.parse(row.estimatedCompletionAt)])
  if (!estimated.length) return null
  const wait = Math.max(...estimated) - nowMs
  if (wait <= 0) return 'Taking longer than estimated'
  const left = formatWait(wait)
  if (estimated.length < live.length) return `At least ${left.replace(/^about /, '')} left`
  return `${left[0]!.toUpperCase()}${left.slice(1)} left`
}

const ACTIVE_BATCH_STATES = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])
const RUNNING_BATCH_STATES = new Set(['RUNNING', 'PAUSING', 'STOPPING'])

/** Pre-start wall-clock copy for `BatchPreparation`'s `RunBar`, or null when unavailable or a replay. */
export function preStartEstimateLabel(
  estimate: BatchExtractionEstimateResponse | null,
): string | null {
  if (!estimate || !estimate.available || estimate.estimatedMs === null || estimate.isReplay) {
    return null
  }
  const queueOccupied =
    estimate.estimatedQueueWaitMs !== null && estimate.estimatedQueueWaitMs >= 60_000
  const base = queueOccupied
    ? `Done in ${formatWait(estimate.estimatedMs)}, after work already queued`
    : `Takes ${formatWait(estimate.estimatedMs)}`
  return estimate.calibrationSource === 'fallback' ? `${base} · rough estimate` : base
}

/** Remaining milliseconds for a live Batch Extraction estimate at `nowMs`, or null when paused/absent. */
export function batchLiveRemainingMs(
  estimate: BatchExtractionLiveEstimate | undefined,
  nowMs?: number,
): number | null {
  if (!estimate || estimate.basis === 'paused' || estimate.remainingMs === null) return null
  const computedAt = Date.parse(estimate.computedAt)
  if (!Number.isFinite(computedAt)) return null
  return Math.max(0, estimate.remainingMs - ((nowMs ?? computedAt) - computedAt))
}

/** Live ETA fragment for `BatchExtractionHistory` and `BatchExtractionMembers` header, without leading separator. */
export function liveBatchEstimateFragment(
  batch: BatchExtraction,
  nowMs?: number,
): string | null {
  if (!batch.members.some((member) => ACTIVE_BATCH_STATES.has(member.executionStatus))) {
    return null
  }
  const liveMs = batchLiveRemainingMs(batch.estimate, nowMs)
  if (liveMs === null) return null
  if (liveMs <= 0) return 'taking longer than estimated'
  const hasRunning = batch.members.some((member) =>
    RUNNING_BATCH_STATES.has(member.executionStatus),
  )
  const base = hasRunning ? `${formatWait(liveMs)} left` : `done in ${formatWait(liveMs)}`
  return batch.estimate?.basis === 'fallback' ? `${base} · rough estimate` : base
}

/** Remaining milliseconds for `summary.runningBatch` at `nowMs`, or null when paused/absent. */
export function runningBatchRemainingMs(
  runningBatch: ProjectContextActivitySummary['runningBatch'],
  nowMs: number,
): number | null {
  if (
    !runningBatch ||
    runningBatch.estimateBasis === 'paused' ||
    !runningBatch.estimatedCompletionAt
  ) {
    return null
  }
  const completionAt = Date.parse(runningBatch.estimatedCompletionAt)
  if (!Number.isFinite(completionAt)) return null
  return Math.max(0, completionAt - nowMs)
}

/** Single-line ETA fragment for `guidedWorkflow` / `ProjectStatus`, or null when paused/absent. */
export function runningBatchEtaFragment(
  runningBatch: ProjectContextActivitySummary['runningBatch'],
  nowMs: number,
): string | null {
  const liveMs = runningBatchRemainingMs(runningBatch, nowMs)
  if (liveMs === null) return null
  return liveMs > 0 ? `${formatWait(liveMs)} left` : 'taking longer than estimated'
}
