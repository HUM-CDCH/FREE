import type { DBOSClient, WorkflowStatus } from '@dbos-inc/dbos-sdk'
import type { CanonicalPackageMetadata, Database, ModelConfigurationStore } from 'db'
import { canonicalPackageStore, db as defaultDb } from 'db'
import {
  batchSelectionExists,
  batchSelectionId,
  modelProfileKey,
  readBatchAttemptMetadata,
  readExtractionWorkflowMetadata,
  type ExtractionWorkflowMetadata,
} from 'extraction/durable'
import { accountMethod } from 'extraction/extraction-method'
import {
  KEI_EXTRACT_CONCURRENCY,
  KEI_EXTRACT_WORKFLOW,
  KEI_PRIORITY,
  KEI_QUEUE,
} from 'extraction/kei-handoff'
import type { BatchExtractionSnapshot, ExtractionModelChoice, KeiExpModelListing } from 'extraction'
import type { ExtractionStrategy } from '../shared/extraction.contract.js'
import type {
  BatchExtractionCalibrationSource,
  BatchExtractionEstimateBasis,
  BatchExtractionEstimateResponse,
  BatchExtractionLiveEstimate,
} from '../shared/batchExtraction.contract.js'
import { studioDbos } from '../server/dbos.js'
import { keiExpClient } from './_extractions.js'
import { persistenceUnavailable } from './_http.js'
import { modelConfigurations } from './_model_config.js'

/** How many completed `kei-extract` workflows calibrate estimates, and how few still fall back. */
const SAMPLE_SIZE = 100
const MIN_GLOBAL_SAMPLES = 3
const MIN_PROJECT_SAMPLES = 2
/** Five-minute TTL for historical calibration, matching `_conversion_queue.ts`. */
export const CALIBRATION_TTL_MS = 5 * 60 * 1000
/** Short sharing window for global live queue reads across 2-second batch polls. */
export const LIVE_QUEUE_TTL_MS = 2_000
/** Retry unavailable artifact metadata after a short cooldown, shared across estimates. */
export const ARTIFACT_METADATA_RETRY_MS = 30_000

const EXTRACT_FLOOR_MS = 5_000
const EXTRACT_OVERHEAD_MS = 3_000
const MIN_MS_PER_KB = 50
const MAX_MS_PER_KB = 60_000
const MIN_MS_PER_PAGE = 500
const MAX_MS_PER_PAGE = 300_000
const DEFAULT_UNKNOWN_PAGES = 5
const BYTES_PER_TOKEN = 4
const FALLBACK_TOKENS_PER_PAGE = 600
const DEFAULT_TEMPLATE_TOKENS = 400
const ARTICLE_WINDOW_TOKENS = 12_000
const FALLBACK_MS_PER_WORK_UNIT = 10_000
const MIN_MS_PER_WORK_UNIT = 500
const MAX_MS_PER_WORK_UNIT = 300_000
const FALLBACK_FLOOR_MS: Record<ExtractionStrategy, number> = {
  ARTICLE: 15_000,
  CATALOG: 20_000,
}
const MAX_METADATA_CACHE = 2_000
const MAX_SETTLED_BATCH_PROBES = 3

const INACTIVE_DURABLE_STATUSES = new Set(['PAUSED', 'STOPPED', 'FAILED', 'COMPLETED'])
const ACTIVE_MEMBER_STATUSES = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])

export type CalibrationSample = Readonly<{
  batchExtractionId?: string | null
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  modelProfile: string
  ms: number
  pageCount: number | null
  markdownBytes: number | null
  schemaBytes?: number | null
}>

export type EstimateTarget = Readonly<{
  batchExtractionId?: string | null
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  modelProfile: string
  schemaStabilised?: boolean
  pageCount: number | null
  markdownBytes: number | null
  schemaBytes?: number | null
}>

export type CalibratedDuration = Readonly<{
  ms: number
  source: Exclude<BatchExtractionCalibrationSource, 'replay'>
  sampleCount: number
}>

export function resolveModelProfile(
  requestedModels: ExtractionModelChoice | null | undefined,
  listing: KeiExpModelListing | null,
): string {
  if (!listing) return modelProfileKey(requestedModels)
  const fieldsKey = requestedModels?.fields ?? listing.defaults.fields
  const reasoningKey = requestedModels?.reasoning ?? listing.defaults.reasoning
  const fieldsModel = listing.models.find((model) => model.key === fieldsKey)?.repo ?? fieldsKey
  const reasoningModel = listing.models.find((model) => model.key === reasoningKey)?.repo ?? reasoningKey
  return `fields=${fieldsModel};reasoning=${reasoningModel}`
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function durationFromSamples(
  samples: readonly CalibrationSample[],
  pageCount: number | null,
  markdownBytes: number | null,
): number {
  if (markdownBytes !== null && markdownBytes > 0) {
    const withKb = samples.filter((sample) => sample.markdownBytes !== null && sample.markdownBytes > 0)
    if (withKb.length > 0) {
      const targetKb = Math.max(1, markdownBytes / 1024)
      const msPerKb = clamp(
        median(withKb.map((sample) => Math.max(0, sample.ms - EXTRACT_OVERHEAD_MS) / Math.max(1, sample.markdownBytes! / 1024))),
        MIN_MS_PER_KB,
        MAX_MS_PER_KB,
      )
      return Math.max(EXTRACT_FLOOR_MS, Math.round(EXTRACT_OVERHEAD_MS + msPerKb * targetKb))
    }
  }
  if (pageCount !== null && pageCount > 0) {
    const withPages = samples.filter((sample) => sample.pageCount !== null && sample.pageCount > 0)
    if (withPages.length > 0) {
      const msPerPage = clamp(
        median(withPages.map((sample) => Math.max(0, sample.ms - EXTRACT_OVERHEAD_MS) / sample.pageCount!)),
        MIN_MS_PER_PAGE,
        MAX_MS_PER_PAGE,
      )
      return Math.max(EXTRACT_FLOOR_MS, Math.round(EXTRACT_OVERHEAD_MS + msPerPage * pageCount))
    }
  }
  return Math.max(EXTRACT_FLOOR_MS, Math.round(median(samples.map((sample) => sample.ms))))
}

export function estimateDocTokens(
  pageCount: number | null,
  markdownBytes: number | null,
): number {
  if (markdownBytes !== null && markdownBytes > 0) {
    return Math.max(1, Math.ceil(markdownBytes / BYTES_PER_TOKEN))
  }
  if (pageCount !== null && pageCount > 0) {
    return pageCount * FALLBACK_TOKENS_PER_PAGE
  }
  return DEFAULT_UNKNOWN_PAGES * FALLBACK_TOKENS_PER_PAGE
}

export function estimateTemplateTokens(
  schemaBytes: number | null | undefined,
): number {
  if (schemaBytes !== null && schemaBytes !== undefined && schemaBytes > 0) {
    return Math.max(1, Math.ceil(schemaBytes / BYTES_PER_TOKEN))
  }
  return DEFAULT_TEMPLATE_TOKENS
}

/**
 * Combines document size and template size into a dimensionless work estimate
 * reflecting multi-window overhead for long Article runs.
 */
export function extractionWorkUnits(
  strategy: ExtractionStrategy,
  pageCount: number | null,
  markdownBytes: number | null,
  schemaBytes?: number | null,
): number {
  const docTokens = estimateDocTokens(pageCount, markdownBytes)
  const docK = docTokens / 1_000
  const tplK = estimateTemplateTokens(schemaBytes) / 1_000
  if (strategy === 'ARTICLE') {
    const windows = Math.max(1, Math.ceil(docTokens / ARTICLE_WINDOW_TOKENS))
    const windowMultiplier = windows > 1 ? 1.5 : 1
    return docK * (0.5 + tplK) * windowMultiplier + tplK * 2
  }
  return docK * (1 + tplK) + tplK * 3
}

function durationFromCrossSchemaSamples(
  samples: readonly CalibrationSample[],
  target: EstimateTarget,
): number {
  if (target.schemaBytes !== null && target.schemaBytes !== undefined && target.schemaBytes > 0) {
    const withSchema = samples.filter(
      (sample) =>
        sample.schemaBytes !== null &&
        sample.schemaBytes !== undefined &&
        sample.schemaBytes > 0 &&
        ((sample.markdownBytes !== null && sample.markdownBytes > 0) ||
          (sample.pageCount !== null && sample.pageCount > 0)),
    )
    if (withSchema.length > 0) {
      const targetWork = extractionWorkUnits(
        target.strategy,
        target.pageCount,
        target.markdownBytes,
        target.schemaBytes,
      )
      const msPerWork = clamp(
        median(
          withSchema.map(
            (sample) =>
              Math.max(0, sample.ms - EXTRACT_OVERHEAD_MS) /
              extractionWorkUnits(
                sample.strategy,
                sample.pageCount,
                sample.markdownBytes,
                sample.schemaBytes,
              ),
          ),
        ),
        MIN_MS_PER_WORK_UNIT,
        MAX_MS_PER_WORK_UNIT,
      )
      return Math.max(EXTRACT_FLOOR_MS, Math.round(EXTRACT_OVERHEAD_MS + msPerWork * targetWork))
    }
  }
  return durationFromSamples(samples, target.pageCount, target.markdownBytes)
}

export function fallbackDurationMs(
  strategy: ExtractionStrategy,
  pageCount: number | null,
  markdownBytes: number | null,
  schemaBytes?: number | null,
): number {
  const work = extractionWorkUnits(strategy, pageCount, markdownBytes, schemaBytes)
  return Math.max(
    FALLBACK_FLOOR_MS[strategy],
    Math.round(EXTRACT_OVERHEAD_MS + work * FALLBACK_MS_PER_WORK_UNIT),
  )
}

/**
 * Resolves a single document's expected extraction duration using the calibration hierarchy:
 * same-batch match -> exact/trial match -> project match -> global `(strategy, modelProfile)` (>= 3 samples) -> fallback.
 */
export function calibrateDuration(
  samples: readonly CalibrationSample[],
  target: EstimateTarget,
): CalibratedDuration {
  if (target.batchExtractionId) {
    const sameBatch = samples.filter(
      (sample) =>
        sample.batchExtractionId === target.batchExtractionId &&
        sample.strategy === target.strategy &&
        sample.modelProfile === target.modelProfile,
    )
    if (sameBatch.length >= 1) {
      return {
        ms: durationFromSamples(sameBatch, target.pageCount, target.markdownBytes),
        source: target.schemaStabilised === false ? 'trial' : 'project',
        sampleCount: sameBatch.length,
      }
    }
  }
  const exact = samples.filter(
    (sample) =>
      sample.projectContextId === target.projectContextId &&
      sample.schemaRevisionId === target.schemaRevisionId &&
      sample.strategy === target.strategy &&
      sample.modelProfile === target.modelProfile,
  )
  if (exact.length >= 1) {
    return {
      ms: durationFromSamples(exact, target.pageCount, target.markdownBytes),
      source: target.schemaStabilised === false ? 'trial' : 'project',
      sampleCount: exact.length,
    }
  }
  const project = samples.filter(
    (sample) =>
      sample.projectContextId === target.projectContextId &&
      sample.strategy === target.strategy &&
      sample.modelProfile === target.modelProfile,
  )
  if (project.length >= MIN_PROJECT_SAMPLES) {
    return {
      ms: durationFromCrossSchemaSamples(project, target),
      source: 'project',
      sampleCount: project.length,
    }
  }
  const global = samples.filter(
    (sample) => sample.strategy === target.strategy && sample.modelProfile === target.modelProfile,
  )
  if (global.length >= MIN_GLOBAL_SAMPLES) {
    return {
      ms: durationFromCrossSchemaSamples(global, target),
      source: 'global',
      sampleCount: global.length,
    }
  }
  return {
    ms: fallbackDurationMs(target.strategy, target.pageCount, target.markdownBytes, target.schemaBytes),
    source: 'fallback',
    sampleCount: 0,
  }
}

export type SimulatedJob = Readonly<{
  workflowId: string
  extractionId: string | null
  remainingMs: number
  estimatedTotalMs: number
  queueAheadCount: number
  basis: Exclude<BatchExtractionEstimateBasis, 'paused'>
  finishAt: number
}>

export type CandidateDocument = Readonly<{
  documentId: string
  artifactReference?: string
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  modelProfile: string
  schemaStabilised?: boolean
  pageCount: number | null
  markdownBytes: number | null
  schemaBytes?: number | null
}>

export type QueueSimulationResult = Readonly<{
  byWorkflowId: ReadonlyMap<string, SimulatedJob>
  byExtractionId: ReadonlyMap<string, SimulatedJob>
  candidate: {
    estimatedMs: number
    estimatedQueueWaitMs: number
    perDocumentMs: Record<string, number>
    calibrationSource: Exclude<BatchExtractionCalibrationSource, 'replay'>
    sampleCount: number
  } | null
}>

function basisForSample(
  source: Exclude<BatchExtractionCalibrationSource, 'replay'>,
): Exclude<BatchExtractionEstimateBasis, 'paused'> {
  return source === 'fallback' ? 'fallback' : 'calibration'
}

function runningRemainingMs(
  nowMs: number,
  startedAt: number,
  expectedMs: number,
  source: Exclude<BatchExtractionCalibrationSource, 'replay'>,
  meta: ExtractionWorkflowMetadata | undefined,
): { remainingMs: number; basis: Exclude<BatchExtractionEstimateBasis, 'paused'> } {
  const elapsed = Math.max(0, nowMs - startedAt)
  const calibratedRemaining = Math.max(0, Math.round(expectedMs - elapsed))
  if (
    meta?.strategy === 'CATALOG' &&
    meta.recordsFinal &&
    meta.totalRecords !== null &&
    meta.totalRecords > 0 &&
    meta.completedCaptures > 0
  ) {
    const denominator = meta.totalCaptures > 0 ? meta.totalCaptures : meta.totalRecords
    const fraction = Math.min(1, meta.completedCaptures / denominator)
    if (fraction >= 1) {
      return {
        remainingMs: elapsed >= expectedMs ? 0 : Math.max(EXTRACT_FLOOR_MS, calibratedRemaining),
        basis: 'progress',
      }
    }
    const progressRemaining = elapsed * ((1 - fraction) / fraction)
    const weight = Math.min(0.85, Math.max(0.25, fraction))
    return {
      remainingMs: Math.max(
        0,
        Math.round(weight * progressRemaining + (1 - weight) * calibratedRemaining),
      ),
      basis: 'progress',
    }
  }
  return { remainingMs: calibratedRemaining, basis: basisForSample(source) }
}

/**
 * Pure 2-slot `kei-extract` queue simulator: priority `1` (interactive) before `10` (batch), oldest `createdAt`
 * first within each priority, excluding `PAUSED`/`STOPPED`/`FAILED`/`COMPLETED` members.
 */
export function simulateExtractionQueue(input: {
  nowMs: number
  liveWorkflows: readonly Pick<WorkflowStatus, 'workflowID' | 'status' | 'priority' | 'createdAt' | 'dequeuedAt'>[]
  metadataByWorkflowId: ReadonlyMap<string, ExtractionWorkflowMetadata>
  samples: readonly CalibrationSample[]
  artifactMetaByRef: ReadonlyMap<string, CanonicalPackageMetadata | null>
  extraQueued?: readonly { workflowId: string; extractionId: string; createdAt: number; meta: ExtractionWorkflowMetadata }[]
  candidates?: readonly CandidateDocument[]
}): QueueSimulationResult {
  const { nowMs, liveWorkflows, metadataByWorkflowId, samples, artifactMetaByRef } = input
  const byWorkflowId = new Map<string, SimulatedJob>()
  const byExtractionId = new Map<string, SimulatedJob>()

  const calibrateForMeta = (meta: ExtractionWorkflowMetadata | undefined): CalibratedDuration => {
    if (!meta) {
      return {
        ms: fallbackDurationMs('CATALOG', null, null),
        source: 'fallback',
        sampleCount: 0,
      }
    }
    const pkg = artifactMetaByRef.get(meta.artifactReference) ?? null
    return calibrateDuration(samples, {
      batchExtractionId: meta.batchExtractionId,
      projectContextId: meta.projectContextId,
      schemaRevisionId: meta.schemaRevisionId,
      strategy: meta.strategy,
      modelProfile: meta.modelProfile,
      pageCount: pkg?.pageCount ?? null,
      markdownBytes: pkg?.markdownBytes ?? null,
      schemaBytes: meta.schemaBytes ?? null,
    })
  }

  const running: Array<{
    workflowID: string
    createdAt: number
    dequeuedAt?: number
    meta: ExtractionWorkflowMetadata | undefined
  }> = []
  const queued: Array<{
    workflowID: string
    priority: number
    createdAt: number
    meta: ExtractionWorkflowMetadata | undefined
  }> = []
  const seenWorkflows = new Set<string>()

  for (const wf of liveWorkflows) {
    seenWorkflows.add(wf.workflowID)
    const meta = metadataByWorkflowId.get(wf.workflowID)
    if (meta && INACTIVE_DURABLE_STATUSES.has(meta.durableStatus)) continue
    if (wf.status === 'PENDING') {
      running.push({ workflowID: wf.workflowID, createdAt: wf.createdAt, dequeuedAt: wf.dequeuedAt, meta })
    } else if (wf.status === 'ENQUEUED' || wf.status === 'DELAYED') {
      queued.push({
        workflowID: wf.workflowID,
        priority: wf.priority ?? KEI_PRIORITY.batch,
        createdAt: wf.createdAt,
        meta,
      })
    }
  }

  for (const extra of input.extraQueued ?? []) {
    if (seenWorkflows.has(extra.workflowId)) continue
    if (INACTIVE_DURABLE_STATUSES.has(extra.meta.durableStatus)) continue
    queued.push({
      workflowID: extra.workflowId,
      priority: KEI_PRIORITY.batch,
      createdAt: extra.createdAt,
      meta: extra.meta,
    })
  }

  const runningFinishTimes: number[] = []
  const runningObserved: Array<{
    meta: ExtractionWorkflowMetadata
    elapsed: number
    docTokens: number
    hasDocSize: boolean
  }> = []
  for (const job of running) {
    const calibrated = calibrateForMeta(job.meta)
    const startedAt = job.dequeuedAt ?? job.createdAt
    const elapsed = Math.max(0, nowMs - startedAt)
    if (job.meta && elapsed > 0) {
      const pkg = artifactMetaByRef.get(job.meta.artifactReference) ?? null
      runningObserved.push({
        meta: job.meta,
        elapsed,
        docTokens: estimateDocTokens(pkg?.pageCount ?? null, pkg?.markdownBytes ?? null),
        hasDocSize: (pkg?.markdownBytes ?? 0) > 0 || (pkg?.pageCount ?? 0) > 0,
      })
    }
    const { remainingMs, basis } = runningRemainingMs(nowMs, startedAt, calibrated.ms, calibrated.source, job.meta)
    const finishAt = nowMs + remainingMs
    runningFinishTimes.push(finishAt)
    const result: SimulatedJob = {
      workflowId: job.workflowID,
      extractionId: job.meta?.extractionId ?? null,
      remainingMs,
      estimatedTotalMs: Math.max(remainingMs, Math.round(elapsed + remainingMs)),
      queueAheadCount: 0,
      basis,
      finishAt,
    }
    byWorkflowId.set(job.workflowID, result)
    if (job.meta) byExtractionId.set(job.meta.extractionId, result)
  }

  /**
   * Uses compatible in-flight `PENDING` workflows as an observed lower bound for pre-start candidates
   * and queued members without altering an overdue running job's own `remainingMs: 0`.
   */
  const liveLowerBoundMs = (target: {
    batchExtractionId?: string | null
    projectContextId: string
    schemaRevisionId: string
    strategy: ExtractionStrategy
    modelProfile: string
    artifactReference?: string | null
    pageCount: number | null
    markdownBytes: number | null
  }): number => {
    let maxFloor = 0
    for (const entry of runningObserved) {
      if (entry.meta.strategy !== target.strategy || entry.meta.modelProfile !== target.modelProfile) continue
      const sameBatch = Boolean(target.batchExtractionId && entry.meta.batchExtractionId === target.batchExtractionId)
      const sameSchema =
        entry.meta.projectContextId === target.projectContextId &&
        entry.meta.schemaRevisionId === target.schemaRevisionId
      if (!sameBatch && !sameSchema) continue
      let floor = entry.elapsed
      if (target.artifactReference && entry.meta.artifactReference === target.artifactReference) {
        floor = entry.elapsed
      } else if (entry.hasDocSize && ((target.markdownBytes ?? 0) > 0 || (target.pageCount ?? 0) > 0)) {
        const scale = clamp(
          estimateDocTokens(target.pageCount, target.markdownBytes) / entry.docTokens,
          0.25,
          4,
        )
        floor = Math.round(entry.elapsed * scale)
      }
      if (floor > maxFloor) maxFloor = floor
    }
    return maxFloor
  }

  runningFinishTimes.sort((a, b) => a - b)
  const slots: number[] =
    runningFinishTimes.length <= KEI_EXTRACT_CONCURRENCY
      ? [
          ...runningFinishTimes,
          ...Array<number>(KEI_EXTRACT_CONCURRENCY - runningFinishTimes.length).fill(nowMs),
        ]
      : runningFinishTimes.slice(runningFinishTimes.length - KEI_EXTRACT_CONCURRENCY)

  const popEarliestSlot = () => {
    let minIdx = 0
    for (let i = 1; i < slots.length; i += 1) {
      if (slots[i]! < slots[minIdx]!) minIdx = i
    }
    return minIdx
  }

  queued.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt || a.workflowID.localeCompare(b.workflowID))

  for (let idx = 0; idx < queued.length; idx += 1) {
    const job = queued[idx]!
    const slotIdx = popEarliestSlot()
    const startAt = Math.max(nowMs, slots[slotIdx]!)
    const calibrated = calibrateForMeta(job.meta)
    const pkg = job.meta ? (artifactMetaByRef.get(job.meta.artifactReference) ?? null) : null
    const expectedMs = job.meta
      ? Math.max(
          calibrated.ms,
          liveLowerBoundMs({
            batchExtractionId: job.meta.batchExtractionId,
            projectContextId: job.meta.projectContextId,
            schemaRevisionId: job.meta.schemaRevisionId,
            strategy: job.meta.strategy,
            modelProfile: job.meta.modelProfile,
            artifactReference: job.meta.artifactReference,
            pageCount: pkg?.pageCount ?? null,
            markdownBytes: pkg?.markdownBytes ?? null,
          }),
        )
      : calibrated.ms
    const finishAt = startAt + expectedMs
    slots[slotIdx] = finishAt
    const remainingMs = Math.max(0, Math.round(finishAt - nowMs))
    const result: SimulatedJob = {
      workflowId: job.workflowID,
      extractionId: job.meta?.extractionId ?? null,
      remainingMs,
      estimatedTotalMs: Math.max(remainingMs, Math.round(finishAt - job.createdAt)),
      queueAheadCount: idx,
      basis: basisForSample(calibrated.source),
      finishAt,
    }
    byWorkflowId.set(job.workflowID, result)
    if (job.meta) byExtractionId.set(job.meta.extractionId, result)
  }

  let candidateResult: QueueSimulationResult['candidate'] = null
  if (input.candidates && input.candidates.length > 0) {
    const ordered = [...input.candidates].sort((a, b) => a.documentId.localeCompare(b.documentId))
    const perDocumentMs: Record<string, number> = {}
    let firstStartAt = Infinity
    let lastFinishAt = nowMs
    let sampleCount = 0
    let calibrationSource: Exclude<BatchExtractionCalibrationSource, 'replay'> = 'fallback'
    const sourceRank: Record<Exclude<BatchExtractionCalibrationSource, 'replay'>, number> = {
      trial: 4,
      project: 3,
      global: 2,
      fallback: 1,
    }

    for (const candidate of ordered) {
      const calibrated = calibrateDuration(samples, candidate)
      const durationMs = Math.max(calibrated.ms, liveLowerBoundMs(candidate))
      perDocumentMs[candidate.documentId] = durationMs
      if (sourceRank[calibrated.source] > sourceRank[calibrationSource]) {
        calibrationSource = calibrated.source
        sampleCount = calibrated.sampleCount
      } else if (calibrated.source === calibrationSource) {
        sampleCount = Math.max(sampleCount, calibrated.sampleCount)
      }
      const slotIdx = popEarliestSlot()
      const startAt = Math.max(nowMs, slots[slotIdx]!)
      firstStartAt = Math.min(firstStartAt, startAt)
      const finishAt = startAt + durationMs
      slots[slotIdx] = finishAt
      lastFinishAt = Math.max(lastFinishAt, finishAt)
    }

    candidateResult = {
      estimatedQueueWaitMs: Math.max(0, Math.round(firstStartAt - nowMs)),
      estimatedMs: Math.max(0, Math.round(lastFinishAt - nowMs)),
      perDocumentMs,
      calibrationSource,
      sampleCount,
    }
  }

  return { byWorkflowId, byExtractionId, candidate: candidateResult }
}

export type ExtractionQueueDependencies = Readonly<{
  kei: () => Pick<DBOSClient, 'listWorkflows'>
  listModels?: () => Promise<KeiExpModelListing>
  readWorkflowMetadata?: typeof readExtractionWorkflowMetadata
  readBatchMetadata?: typeof readBatchAttemptMetadata
  readArtifactMetadata?: (artifactReference: string) => Promise<CanonicalPackageMetadata | null>
  now?: () => number
}>

function touchBounded<K>(
  collection: { size: number; has(k: K): boolean; delete(k: K): boolean; keys(): IterableIterator<K> },
  key: K,
): void {
  if (collection.has(key)) collection.delete(key)
  else if (collection.size >= MAX_METADATA_CACHE) {
    const oldest = collection.keys().next().value
    if (oldest !== undefined) collection.delete(oldest)
  }
}

export function createExtractionQueueEstimator(deps: ExtractionQueueDependencies) {
  const now = deps.now ?? Date.now
  const readWorkflowMetadata = deps.readWorkflowMetadata ?? readExtractionWorkflowMetadata
  const readBatchMetadata = deps.readBatchMetadata ?? readBatchAttemptMetadata
  const readArtifactRaw =
    deps.readArtifactMetadata ?? ((ref: string) => canonicalPackageStore.readMetadata(ref))

  type LiveWorkflows = Awaited<ReturnType<ReturnType<ExtractionQueueDependencies['kei']>['listWorkflows']>>
  type LiveQueueSnapshot = {
    liveWorkflows: LiveWorkflows
    metadataByWorkflowId: ReadonlyMap<string, ExtractionWorkflowMetadata>
  }
  type CalibrationSampleRecord = Readonly<{
    kind: 'sample'
    sample: CalibrationSample
    artifactReference: string
    requestedModels: ExtractionModelChoice | null
    profileResolved: boolean
    dimensionsMissing: boolean
  }>
  type CalibrationRecord = CalibrationSampleRecord | Readonly<{ kind: 'excluded' }>
  type CalibrationOutcome = CalibrationRecord | Readonly<{ kind: 'retry' }>

  const artifactCache = new Map<string, { metadata: CanonicalPackageMetadata | null; expiresAt: number }>()
  const artifactInFlight = new Map<string, Promise<CanonicalPackageMetadata | null>>()
  let modelListingCache: { at: number; listing: KeiExpModelListing } | null = null
  let modelListingInFlight: Promise<KeiExpModelListing | null> | null = null
  const calibrationByWorkflowId = new Map<string, CalibrationRecord>()
  const settledExtractions = new Set<string>()
  const pendingWorkflowIds = new Set<string>()
  const calibrationInFlight = new Map<string, Promise<void>>()
  let historyAt: number | null = null
  let historyInFlight: Promise<void> | null = null
  let liveQueueCache: (LiveQueueSnapshot & { at: number }) | null = null
  let liveQueueInFlight: Promise<LiveQueueSnapshot> | null = null
  const batchMetadataInFlight = new Map<string, Promise<ReadonlyMap<string, ExtractionWorkflowMetadata>>>()

  async function readModelListing(): Promise<KeiExpModelListing | null> {
    if (!deps.listModels) return null
    if (modelListingCache && now() - modelListingCache.at < CALIBRATION_TTL_MS) {
      return modelListingCache.listing
    }
    if (!modelListingInFlight) {
      modelListingInFlight = deps
        .listModels()
        .then((listing) => {
          if (listing) modelListingCache = { at: now(), listing }
          return listing
        })
        .catch(() => null)
        .finally(() => {
          modelListingInFlight = null
        })
    }
    return modelListingInFlight
  }

  function normalizeMetaProfile(
    meta: ExtractionWorkflowMetadata,
    listing: KeiExpModelListing | null,
  ): ExtractionWorkflowMetadata {
    if (meta.modelProfileResolved || !listing) return meta
    return {
      ...meta,
      modelProfile: resolveModelProfile(meta.requestedModels, listing),
    }
  }

  async function readCachedArtifactMetadata(artifactReference: string): Promise<CanonicalPackageMetadata | null> {
    const cached = artifactCache.get(artifactReference)
    if (cached && now() < cached.expiresAt) return cached.metadata
    let pending = artifactInFlight.get(artifactReference)
    if (!pending) {
      pending = readArtifactRaw(artifactReference)
        .catch(() => null)
        .then((meta) => {
          touchBounded(artifactCache, artifactReference)
          artifactCache.set(artifactReference, {
            metadata: meta,
            expiresAt: meta === null ? now() + ARTIFACT_METADATA_RETRY_MS : Infinity,
          })
          return meta
        })
        .finally(() => {
          artifactInFlight.delete(artifactReference)
        })
      artifactInFlight.set(artifactReference, pending)
    }
    return pending
  }

  async function resolveArtifacts(references: Iterable<string>): Promise<Map<string, CanonicalPackageMetadata | null>> {
    const unique = [...new Set(references)]
    const entries = await Promise.all(
      unique.map(async (ref) => [ref, await readCachedArtifactMetadata(ref)] as const),
    )
    return new Map(entries)
  }

  async function readBatchMetadataShared(
    batchIds: readonly string[],
  ): Promise<ReadonlyMap<string, ExtractionWorkflowMetadata>> {
    const unique = [...new Set(batchIds)]
    if (unique.length === 0) return new Map()
    const requested = new Set(unique)
    const waiting = new Set<Promise<ReadonlyMap<string, ExtractionWorkflowMetadata>>>()
    const missing: string[] = []
    for (const id of unique) {
      const active = batchMetadataInFlight.get(id)
      if (active) waiting.add(active)
      else missing.push(id)
    }
    if (missing.length > 0) {
      const fetchPromise = readBatchMetadata(missing).finally(() => {
        for (const id of missing) batchMetadataInFlight.delete(id)
      })
      for (const id of missing) batchMetadataInFlight.set(id, fetchPromise)
      waiting.add(fetchPromise)
    }
    const maps = await Promise.all(waiting)
    const merged = new Map<string, ExtractionWorkflowMetadata>()
    for (const map of maps) {
      for (const [extractionId, meta] of map) {
        if (!meta.batchExtractionId || requested.has(meta.batchExtractionId)) {
          merged.set(extractionId, meta)
        }
      }
    }
    return merged
  }

  function currentSamples(): CalibrationSample[] {
    const samples: CalibrationSample[] = []
    for (const record of calibrationByWorkflowId.values()) {
      if (record.kind === 'sample') samples.push(record.sample)
    }
    return samples
  }

  function publishCalibrationOutcome(
    workflowId: string,
    outcome: CalibrationOutcome,
    extractionId?: string,
  ): void {
    if (outcome.kind === 'retry') {
      touchBounded(pendingWorkflowIds, workflowId)
      pendingWorkflowIds.add(workflowId)
      return
    }
    touchBounded(calibrationByWorkflowId, workflowId)
    calibrationByWorkflowId.set(workflowId, outcome)
    pendingWorkflowIds.delete(workflowId)
    if (extractionId) {
      touchBounded(settledExtractions, extractionId)
      settledExtractions.add(extractionId)
    }
    if (liveQueueCache?.liveWorkflows.some((wf) => wf.workflowID === workflowId)) {
      liveQueueCache = { ...liveQueueCache, at: -Infinity }
    }
  }

  function needsEnrichment(
    record: CalibrationRecord,
    listing: KeiExpModelListing | null,
    meta?: ExtractionWorkflowMetadata,
  ): record is CalibrationSampleRecord {
    if (record.kind !== 'sample') return false
    if (record.dimensionsMissing) return true
    if (!record.profileResolved && (listing !== null || Boolean(meta?.modelProfileResolved))) return true
    return false
  }

  async function enrichIncompleteSamples(
    workflowIds: Iterable<string>,
    listing: KeiExpModelListing | null,
    knownMeta?: ReadonlyMap<string, ExtractionWorkflowMetadata>,
  ): Promise<void> {
    const ids = [...workflowIds]
    const waitPromises = new Set<Promise<void>>()
    const needArtifacts: { workflowId: string; record: CalibrationSampleRecord; meta?: ExtractionWorkflowMetadata }[] = []

    for (const id of ids) {
      const record = calibrationByWorkflowId.get(id)
      const meta = knownMeta?.get(id)
      if (!record || !needsEnrichment(record, listing, meta)) continue

      // Profile-only enrichment needs no I/O: update the same workflow entry in place immediately.
      if (!record.dimensionsMissing) {
        const modelProfile = meta?.modelProfileResolved
          ? meta.modelProfile
          : resolveModelProfile(record.requestedModels, listing)
        publishCalibrationOutcome(
          id,
          {
            ...record,
            sample: { ...record.sample, modelProfile },
            profileResolved: true,
          },
          meta?.extractionId,
        )
        continue
      }

      const inFlight = calibrationInFlight.get(id)
      if (inFlight) {
        waitPromises.add(inFlight)
        continue
      }
      needArtifacts.push({ workflowId: id, record, meta })
    }

    if (needArtifacts.length > 0) {
      const claimedIds = needArtifacts.map((item) => item.workflowId)
      const run = (async () => {
        const artifacts = await resolveArtifacts(needArtifacts.map((item) => item.record.artifactReference))
        for (const item of needArtifacts) {
          const current = calibrationByWorkflowId.get(item.workflowId)
          if (!current || current.kind !== 'sample') continue
          const pkg = artifacts.get(current.artifactReference) ?? null
          const hasDims = pkg !== null && (pkg.pageCount !== null || pkg.markdownBytes !== null)
          const resolveProfileNow =
            !current.profileResolved && (listing !== null || Boolean(item.meta?.modelProfileResolved))
          const modelProfile = resolveProfileNow
            ? item.meta?.modelProfileResolved
              ? item.meta.modelProfile
              : resolveModelProfile(current.requestedModels, listing)
            : current.sample.modelProfile
          if (!hasDims && !resolveProfileNow) continue
          publishCalibrationOutcome(
            item.workflowId,
            {
              ...current,
              sample: {
                ...current.sample,
                modelProfile,
                pageCount: hasDims ? pkg.pageCount : current.sample.pageCount,
                markdownBytes: hasDims ? pkg.markdownBytes : current.sample.markdownBytes,
              },
              profileResolved: current.profileResolved || resolveProfileNow,
              dimensionsMissing: current.dimensionsMissing && !hasDims,
            },
            item.meta?.extractionId,
          )
        }
      })().finally(() => {
        for (const id of claimedIds) calibrationInFlight.delete(id)
      })
      for (const id of claimedIds) calibrationInFlight.set(id, run)
      waitPromises.add(run)
    }

    if (waitPromises.size > 0) await Promise.all(waitPromises)
  }

  async function acquireCalibration(input: {
    workflows?: readonly WorkflowStatus[]
    workflowIds?: readonly string[]
    knownMeta?: ReadonlyMap<string, ExtractionWorkflowMetadata>
    listing: KeiExpModelListing | null
  }): Promise<void> {
    const knownMeta = input.knownMeta ?? new Map<string, ExtractionWorkflowMetadata>()
    const statusById = new Map<string, WorkflowStatus>()
    for (const wf of input.workflows ?? []) statusById.set(wf.workflowID, wf)

    const candidateIds = new Set<string>([
      ...statusById.keys(),
      ...(input.workflowIds ?? []),
      ...knownMeta.keys(),
    ])
    if (candidateIds.size === 0) return

    const waitPromises = new Set<Promise<void>>()
    const claimedIds: string[] = []
    const toFetchStatusIds: string[] = []
    const incompleteExistingIds: string[] = []

    for (const id of candidateIds) {
      const existing = calibrationByWorkflowId.get(id)
      if (existing) {
        touchBounded(calibrationByWorkflowId, id)
        calibrationByWorkflowId.set(id, existing)
        pendingWorkflowIds.delete(id)
        const meta = knownMeta.get(id)
        if (meta) {
          touchBounded(settledExtractions, meta.extractionId)
          settledExtractions.add(meta.extractionId)
        }
        if (needsEnrichment(existing, input.listing, meta)) incompleteExistingIds.push(id)
        continue
      }
      const inFlight = calibrationInFlight.get(id)
      if (inFlight) {
        waitPromises.add(inFlight)
        continue
      }
      const meta = knownMeta.get(id)
      if (meta && meta.attemptOutcome !== null && (meta.attemptOutcome !== 'COMPLETED' || meta.attemptCount !== 1)) {
        publishCalibrationOutcome(id, { kind: 'excluded' }, meta.extractionId)
        continue
      }
      claimedIds.push(id)
      if (!statusById.has(id)) toFetchStatusIds.push(id)
    }

    if (claimedIds.length > 0) {
      const run = (async () => {
        if (toFetchStatusIds.length > 0) {
          const rows = await deps.kei().listWorkflows({
            workflowIDs: toFetchStatusIds,
            loadInput: false,
            loadOutput: false,
          })
          for (const wf of rows) statusById.set(wf.workflowID, wf)
        }

        const timed: { workflowId: string; ms: number }[] = []
        for (const id of claimedIds) {
          const wf = statusById.get(id)
          const meta = knownMeta.get(id)
          if (!wf || (wf.status !== 'SUCCESS' && wf.status !== 'PENDING' && wf.status !== 'ENQUEUED' && wf.status !== 'DELAYED')) {
            publishCalibrationOutcome(id, { kind: 'excluded' }, meta?.extractionId)
          } else if (wf.status !== 'SUCCESS') {
            publishCalibrationOutcome(id, { kind: 'retry' })
          } else {
            const ended = wf.completedAt ?? wf.updatedAt
            const ms = wf.dequeuedAt !== undefined && ended !== undefined ? ended - wf.dequeuedAt : 0
            if (ms > 0) timed.push({ workflowId: id, ms })
            else publishCalibrationOutcome(id, { kind: 'excluded' }, meta?.extractionId)
          }
        }
        if (timed.length === 0) return

        const unknownMetaIds = timed.map((item) => item.workflowId).filter((id) => !knownMeta.has(id))
        const fetchedMeta =
          unknownMetaIds.length > 0
            ? await readWorkflowMetadata(unknownMetaIds)
            : new Map<string, ExtractionWorkflowMetadata>()

        const eligible: { workflowId: string; ms: number; meta: ExtractionWorkflowMetadata }[] = []
        for (const item of timed) {
          const rawMeta = knownMeta.get(item.workflowId) ?? fetchedMeta.get(item.workflowId)
          if (!rawMeta) {
            publishCalibrationOutcome(item.workflowId, { kind: 'excluded' })
          } else if (rawMeta.attemptOutcome === null) {
            publishCalibrationOutcome(item.workflowId, { kind: 'retry' })
          } else if (rawMeta.attemptOutcome !== 'COMPLETED' || rawMeta.attemptCount !== 1) {
            // Calibrate strictly on single-attempt completed extractions, never on paused/failed/stopped or resumed attempts.
            publishCalibrationOutcome(item.workflowId, { kind: 'excluded' }, rawMeta.extractionId)
          } else {
            eligible.push({ workflowId: item.workflowId, ms: item.ms, meta: rawMeta })
          }
        }
        if (eligible.length === 0) return

        const artifacts = await resolveArtifacts(eligible.map((item) => item.meta.artifactReference))
        for (const item of eligible) {
          const meta = normalizeMetaProfile(item.meta, input.listing)
          const pkg = artifacts.get(meta.artifactReference) ?? null
          const hasDims = pkg !== null && (pkg.pageCount !== null || pkg.markdownBytes !== null)
          publishCalibrationOutcome(
            item.workflowId,
            {
              kind: 'sample',
              sample: {
                batchExtractionId: meta.batchExtractionId,
                projectContextId: meta.projectContextId,
                schemaRevisionId: meta.schemaRevisionId,
                strategy: meta.strategy,
                modelProfile: meta.modelProfile,
                ms: item.ms,
                pageCount: pkg?.pageCount ?? null,
                markdownBytes: pkg?.markdownBytes ?? null,
                schemaBytes: meta.schemaBytes ?? null,
              },
              artifactReference: meta.artifactReference,
              requestedModels: item.meta.requestedModels,
              profileResolved: item.meta.modelProfileResolved || input.listing !== null,
              dimensionsMissing: !hasDims,
            },
            meta.extractionId,
          )
        }
      })().finally(() => {
        for (const id of claimedIds) calibrationInFlight.delete(id)
      })

      for (const id of claimedIds) calibrationInFlight.set(id, run)
      waitPromises.add(run)
    }

    if (incompleteExistingIds.length > 0) {
      waitPromises.add(enrichIncompleteSamples(incompleteExistingIds, input.listing, knownMeta))
    }
    if (waitPromises.size > 0) await Promise.all(waitPromises)
    for (const [id, meta] of knownMeta) {
      if (calibrationByWorkflowId.has(id)) {
        touchBounded(settledExtractions, meta.extractionId)
        settledExtractions.add(meta.extractionId)
      }
    }
  }

  async function acquireBatchCompletions(
    batchMeta: ReadonlyMap<string, ExtractionWorkflowMetadata>,
    listing: KeiExpModelListing | null,
  ): Promise<void> {
    const completedMeta = new Map<string, ExtractionWorkflowMetadata>()
    for (const meta of batchMeta.values()) {
      if (meta.attemptOutcome !== null) completedMeta.set(meta.workflowId, meta)
    }
    if (completedMeta.size === 0) return
    await acquireCalibration({ knownMeta: completedMeta, listing })
  }

  async function ensureCalibrationHistory(listing: KeiExpModelListing | null): Promise<void> {
    if (historyAt !== null && now() - historyAt < CALIBRATION_TTL_MS) return
    if (!historyInFlight) {
      historyInFlight = (async () => {
        const completed = await deps.kei().listWorkflows({
          workflowName: KEI_EXTRACT_WORKFLOW,
          status: 'SUCCESS',
          queueName: [KEI_QUEUE.extract],
          sortDesc: true,
          limit: SAMPLE_SIZE,
          loadInput: false,
          loadOutput: false,
        })
        await acquireCalibration({ workflows: completed, listing })
        historyAt = now()
      })().finally(() => {
        historyInFlight = null
      })
    }
    return historyInFlight
  }

  async function readBaseLiveQueue(): Promise<LiveQueueSnapshot> {
    if (liveQueueCache && now() - liveQueueCache.at < LIVE_QUEUE_TTL_MS) {
      return {
        liveWorkflows: liveQueueCache.liveWorkflows,
        metadataByWorkflowId: liveQueueCache.metadataByWorkflowId,
      }
    }
    if (!liveQueueInFlight) {
      liveQueueInFlight = (async () => {
        const liveWorkflows = await deps.kei().listWorkflows({
          workflowName: KEI_EXTRACT_WORKFLOW,
          status: ['ENQUEUED', 'PENDING'],
          queueName: [KEI_QUEUE.extract],
          loadInput: false,
          loadOutput: false,
        })
        const metadataByWorkflowId =
          liveWorkflows.length > 0
            ? await readWorkflowMetadata(liveWorkflows.map((wf) => wf.workflowID))
            : new Map<string, ExtractionWorkflowMetadata>()
        const currentLiveIds = new Set(liveWorkflows.map((wf) => wf.workflowID))
        for (const wf of liveQueueCache?.liveWorkflows ?? []) {
          if (!currentLiveIds.has(wf.workflowID) && !calibrationByWorkflowId.has(wf.workflowID)) {
            touchBounded(pendingWorkflowIds, wf.workflowID)
            pendingWorkflowIds.add(wf.workflowID)
          }
        }
        const staleFromRace = liveWorkflows.some((wf) => calibrationByWorkflowId.has(wf.workflowID))
        liveQueueCache = { at: staleFromRace ? -Infinity : now(), liveWorkflows, metadataByWorkflowId }
        return { liveWorkflows, metadataByWorkflowId }
      })().finally(() => {
        liveQueueInFlight = null
      })
    }
    return liveQueueInFlight
  }

  async function readLiveQueueState(extraMetadata: readonly ExtractionWorkflowMetadata[] = []) {
    const listing = await readModelListing()
    const previouslySettledIds = [...calibrationByWorkflowId.keys()]
    const [{ liveWorkflows, metadataByWorkflowId: baseMeta }] = await Promise.all([
      readBaseLiveQueue(),
      ensureCalibrationHistory(listing),
    ])
    if (pendingWorkflowIds.size > 0) {
      await acquireCalibration({ workflowIds: [...pendingWorkflowIds], listing })
    }
    if (previouslySettledIds.length > 0) {
      await enrichIncompleteSamples(previouslySettledIds, listing)
    }
    const metadataByWorkflowId = new Map<string, ExtractionWorkflowMetadata>()
    for (const [workflowId, meta] of baseMeta) {
      metadataByWorkflowId.set(workflowId, normalizeMetaProfile(meta, listing))
    }
    for (const meta of extraMetadata) {
      metadataByWorkflowId.set(meta.workflowId, normalizeMetaProfile(meta, listing))
    }
    const artifactRefs = [
      ...[...metadataByWorkflowId.values()].map((m) => m.artifactReference),
      ...extraMetadata.map((m) => m.artifactReference),
    ]
    return {
      liveWorkflows,
      samples: currentSamples(),
      metadataByWorkflowId,
      artifactRefs,
      listing,
    }
  }

  async function estimatePreStart(input: {
    projectContextId: string
    schemaRevisionId: string
    strategy: ExtractionStrategy
    schemaBytes?: number | null
    modelProfile?: string
    requestedModels?: ExtractionModelChoice | null
    schemaStabilised: boolean
    documents: readonly { sourceDocumentId: string; artifactReference: string }[]
  }): Promise<BatchExtractionEstimateResponse> {
    const { liveWorkflows, samples, metadataByWorkflowId, artifactRefs, listing } = await readLiveQueueState()
    const resolvedProfile =
      input.requestedModels !== undefined && listing !== null
        ? resolveModelProfile(input.requestedModels, listing)
        : input.modelProfile ?? resolveModelProfile(input.requestedModels ?? null, listing)
    const artifactMetaByRef = await resolveArtifacts([
      ...artifactRefs,
      ...input.documents.map((d) => d.artifactReference),
    ])
    const totalPages = input.documents.reduce(
      (sum, doc) => sum + (artifactMetaByRef.get(doc.artifactReference)?.pageCount ?? 0),
      0,
    )
    const candidates: CandidateDocument[] = input.documents.map((doc) => {
      const pkg = artifactMetaByRef.get(doc.artifactReference) ?? null
      return {
        documentId: doc.sourceDocumentId,
        artifactReference: doc.artifactReference,
        projectContextId: input.projectContextId,
        schemaRevisionId: input.schemaRevisionId,
        strategy: input.strategy,
        modelProfile: resolvedProfile,
        schemaStabilised: input.schemaStabilised,
        pageCount: pkg?.pageCount ?? null,
        markdownBytes: pkg?.markdownBytes ?? null,
        schemaBytes: input.schemaBytes ?? null,
      }
    })
    const sim = simulateExtractionQueue({
      nowMs: now(),
      liveWorkflows,
      metadataByWorkflowId,
      samples,
      artifactMetaByRef,
      candidates,
    })
    const result = sim.candidate
    if (!result) {
      return {
        available: false,
        estimatedMs: null,
        estimatedQueueWaitMs: null,
        calibrationSource: 'fallback',
        sampleCount: 0,
        documentCount: input.documents.length,
        totalPages,
      }
    }
    return {
      available: true,
      estimatedMs: result.estimatedMs,
      estimatedQueueWaitMs: result.estimatedQueueWaitMs,
      perDocumentMs: result.perDocumentMs,
      calibrationSource: result.calibrationSource,
      sampleCount: result.sampleCount,
      documentCount: input.documents.length,
      totalPages,
    }
  }

  async function computeLiveBatchEstimates(
    targets: readonly {
      batchExtractionId: string
      createdAtMs: number | null
      members?: readonly { extractionId: string; executionStatus: string }[]
    }[],
  ): Promise<{
    nowMs: number
    batchEstimates: ReadonlyMap<string, BatchExtractionLiveEstimate>
    memberEstimates: ReadonlyMap<string, BatchExtractionLiveEstimate>
  }> {
    const batchEstimates = new Map<string, BatchExtractionLiveEstimate>()
    const memberEstimates = new Map<string, BatchExtractionLiveEstimate>()
    const nowMs = now()
    if (targets.length === 0) return { nowMs, batchEstimates, memberEstimates }

    const batchAttemptMeta = await readBatchMetadataShared(targets.map((target) => target.batchExtractionId))

    const { liveWorkflows, metadataByWorkflowId, artifactRefs, listing } = await readLiveQueueState([
      ...batchAttemptMeta.values(),
    ])
    await acquireBatchCompletions(batchAttemptMeta, listing)
    const samples = currentSamples()
    const artifactMetaByRef = await resolveArtifacts(artifactRefs)
    const membersByBatch = new Map<string, ExtractionWorkflowMetadata[]>()
    for (const rawMeta of batchAttemptMeta.values()) {
      if (!rawMeta.batchExtractionId) continue
      const list = membersByBatch.get(rawMeta.batchExtractionId) ?? []
      list.push(normalizeMetaProfile(rawMeta, listing))
      membersByBatch.set(rawMeta.batchExtractionId, list)
    }

    const extraQueued: {
      workflowId: string
      extractionId: string
      createdAt: number
      meta: ExtractionWorkflowMetadata
    }[] = []
    for (const target of targets) {
      const targetMembers = target.members ?? (membersByBatch.get(target.batchExtractionId) ?? []).map((meta) => ({
        extractionId: meta.extractionId,
        executionStatus: meta.durableStatus,
      }))
      for (const member of targetMembers) {
        if (!ACTIVE_MEMBER_STATUSES.has(member.executionStatus)) continue
        const rawMeta = batchAttemptMeta.get(member.extractionId)
        if (!rawMeta) continue
        extraQueued.push({
          workflowId: rawMeta.workflowId,
          extractionId: member.extractionId,
          createdAt: target.createdAtMs ?? nowMs,
          meta: normalizeMetaProfile(rawMeta, listing),
        })
      }
    }

    const computedAt = new Date(nowMs).toISOString()
    const sim = simulateExtractionQueue({
      nowMs,
      liveWorkflows,
      metadataByWorkflowId,
      samples,
      artifactMetaByRef,
      extraQueued,
    })

    for (const target of targets) {
      const targetMembers = target.members ?? (membersByBatch.get(target.batchExtractionId) ?? []).map((meta) => ({
        extractionId: meta.extractionId,
        executionStatus: meta.durableStatus,
      }))
      const activeSimJobs: SimulatedJob[] = []
      let hasPaused = false
      for (const member of targetMembers) {
        if (member.executionStatus === 'PAUSED') {
          hasPaused = true
          memberEstimates.set(member.extractionId, {
            remainingMs: null,
            estimatedTotalMs: null,
            queueAheadCount: 0,
            basis: 'paused',
            computedAt,
          })
          continue
        }
        if (!ACTIVE_MEMBER_STATUSES.has(member.executionStatus)) continue
        const job = sim.byExtractionId.get(member.extractionId)
        if (!job) continue
        activeSimJobs.push(job)
        memberEstimates.set(member.extractionId, {
          remainingMs: job.remainingMs,
          estimatedTotalMs: job.estimatedTotalMs,
          queueAheadCount: job.queueAheadCount,
          basis: job.basis,
          computedAt,
        })
      }

      if (activeSimJobs.length === 0 && hasPaused) {
        batchEstimates.set(target.batchExtractionId, {
          remainingMs: null,
          estimatedTotalMs: null,
          queueAheadCount: 0,
          basis: 'paused',
          computedAt,
        })
        continue
      }

      if (activeSimJobs.length > 0) {
        const remainingMs = Math.max(...activeSimJobs.map((job) => job.remainingMs))
        const estimatedTotalMs =
          target.createdAtMs !== null
            ? Math.max(remainingMs, Math.round(nowMs + remainingMs - target.createdAtMs))
            : remainingMs
        const queueAheadCount = Math.min(...activeSimJobs.map((job) => job.queueAheadCount))
        const basis: Exclude<BatchExtractionEstimateBasis, 'paused'> = activeSimJobs.some(
          (job) => job.basis === 'progress',
        )
          ? 'progress'
          : activeSimJobs.some((job) => job.basis === 'calibration')
            ? 'calibration'
            : 'fallback'
        batchEstimates.set(target.batchExtractionId, {
          remainingMs,
          estimatedTotalMs,
          queueAheadCount,
          basis,
          computedAt,
        })
      }
    }

    return { nowMs, batchEstimates, memberEstimates }
  }

  async function estimateLiveBatches(
    batches: readonly BatchExtractionSnapshot[],
  ): Promise<{
    batchEstimates: ReadonlyMap<string, BatchExtractionLiveEstimate>
    memberEstimates: ReadonlyMap<string, BatchExtractionLiveEstimate>
  }> {
    const activeBatches = batches.filter(
      (batch) => batch.executionStatus === 'QUEUED' || batch.executionStatus === 'RUNNING',
    )
    const settledToProbe = batches
      .filter(
        (batch) =>
          batch.executionStatus !== 'QUEUED' &&
          batch.executionStatus !== 'RUNNING' &&
          batch.members.some(
            (member) =>
              member.executionStatus === 'COMPLETED' &&
              !settledExtractions.has(member.extractionId),
          ),
      )
      .slice(0, MAX_SETTLED_BATCH_PROBES)

    if (settledToProbe.length > 0) {
      const [settledMeta, listing] = await Promise.all([
        readBatchMetadataShared(settledToProbe.map((batch) => batch.batchExtractionId)),
        readModelListing(),
      ])
      await acquireBatchCompletions(settledMeta, listing)
      for (const batch of settledToProbe) {
        for (const member of batch.members) {
          if (member.executionStatus === 'COMPLETED' && !settledMeta.has(member.extractionId)) {
            touchBounded(settledExtractions, member.extractionId)
            settledExtractions.add(member.extractionId)
          }
        }
      }
    }
    if (activeBatches.length === 0) {
      return { batchEstimates: new Map(), memberEstimates: new Map() }
    }
    const { batchEstimates, memberEstimates } = await computeLiveBatchEstimates(
      activeBatches.map((batch) => ({
        batchExtractionId: batch.batchExtractionId,
        createdAtMs: batch.createdAt.getTime(),
        members: batch.members,
      })),
    )
    return { batchEstimates, memberEstimates }
  }

  async function enrichRunningBatches(
    projectContexts: readonly {
      projectContextId: string
      summary: { runningBatch: { batchExtractionId: string } | null }
    }[],
  ): Promise<ReadonlyMap<string, { estimatedCompletionAt: string | null; estimateBasis: BatchExtractionEstimateBasis }>> {
    const result = new Map<string, { estimatedCompletionAt: string | null; estimateBasis: BatchExtractionEstimateBasis }>()
    const runningProjects = projectContexts.flatMap((project) =>
      project.summary.runningBatch
        ? [{ projectContextId: project.projectContextId, batchExtractionId: project.summary.runningBatch.batchExtractionId }]
        : [],
    )
    if (runningProjects.length === 0) return result

    const uniqueBatches = new Map<string, { batchExtractionId: string; createdAtMs: number | null }>()
    for (const item of runningProjects) {
      if (!uniqueBatches.has(item.batchExtractionId)) {
        uniqueBatches.set(item.batchExtractionId, {
          batchExtractionId: item.batchExtractionId,
          createdAtMs: null,
        })
      }
    }
    const { nowMs, batchEstimates } = await computeLiveBatchEstimates([...uniqueBatches.values()])
    for (const item of runningProjects) {
      const estimate = batchEstimates.get(item.batchExtractionId)
      if (!estimate) continue
      result.set(item.projectContextId, {
        estimatedCompletionAt:
          estimate.remainingMs === null ? null : new Date(nowMs + estimate.remainingMs).toISOString(),
        estimateBasis: estimate.basis,
      })
    }
    return result
  }

  async function countDocumentPages(artifactReferences: readonly string[]): Promise<number> {
    const resolved = await resolveArtifacts(artifactReferences)
    return artifactReferences.reduce((sum, ref) => sum + (resolved.get(ref)?.pageCount ?? 0), 0)
  }

  return {
    estimatePreStart,
    estimateLiveBatches,
    enrichRunningBatches,
    countDocumentPages,
  }
}

export type ResolvedBatchEstimateInput =
  | Readonly<{ replay: true }>
  | Readonly<{ replay: false; requestedModels: ExtractionModelChoice | null; modelProfile: string }>

/** Resolves the account extraction profile and replay status for pre-start batch estimation without placing model policy in the start handler. */
export async function resolveBatchEstimateInput(input: {
  researcherAccountId: string
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  sourceDocumentIds: readonly string[]
  force?: boolean
  configurations?: Pick<ModelConfigurationStore, 'read'>
  selectionExists?: (projectContextId: string, selectionId: string) => Promise<boolean>
}): Promise<ResolvedBatchEstimateInput> {
  const configStore = input.configurations ?? modelConfigurations()
  const storedConfig = await configStore
    .read(input.researcherAccountId)
    .catch((cause) => {
      throw persistenceUnavailable(cause)
    })
  const method = accountMethod(storedConfig, input.strategy)
  if (!input.force) {
    const selId = batchSelectionId({
      projectContextId: input.projectContextId,
      schemaRevisionId: input.schemaRevisionId,
      strategy: input.strategy,
      sourceDocumentIds: input.sourceDocumentIds,
      method,
    })
    const checkSelection =
      input.selectionExists ??
      ((projectId: string, selectionId: string) => batchSelectionExists(defaultDb, projectId, selectionId))
    const replayed = await checkSelection(input.projectContextId, selId).catch((cause) => {
      throw persistenceUnavailable(cause)
    })
    if (replayed) return { replay: true }
  }
  return {
    replay: false,
    requestedModels: method.models,
    modelProfile: modelProfileKey(method.models),
  }
}

/** Process-wide shared estimator (shared in-flight reads, 5-minute history TTL, bounded caches, 2-second live queue share). */
export const extractionQueueEstimator = createExtractionQueueEstimator({
  kei: () => studioDbos().kei,
  listModels: () => keiExpClient.listModels(),
})

export function databaseUnavailable(cause: unknown): boolean {
  return cause instanceof Error && /not launched DBOS/i.test(cause.message)
}

export type ExtractionQueueEstimator = ReturnType<typeof createExtractionQueueEstimator>
export type { Database }
