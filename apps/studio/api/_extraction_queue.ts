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

const EXTRACT_FLOOR_MS = 5_000
const EXTRACT_OVERHEAD_MS = 3_000
const MIN_MS_PER_KB = 50
const MAX_MS_PER_KB = 60_000
const MIN_MS_PER_PAGE = 500
const MAX_MS_PER_PAGE = 300_000
const DEFAULT_UNKNOWN_PAGES = 5
const DEFAULT_MS_PER_PAGE: Record<ExtractionStrategy, number> = {
  ARTICLE: 10_000,
  CATALOG: 20_000,
}
const FALLBACK_FLOOR_MS: Record<ExtractionStrategy, number> = {
  ARTICLE: 15_000,
  CATALOG: 20_000,
}
const MAX_METADATA_CACHE = 2_000
const MAX_UNTRACKED_SETTLED_BATCHES = 3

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

export function fallbackDurationMs(
  strategy: ExtractionStrategy,
  pageCount: number | null,
  markdownBytes: number | null,
): number {
  const pages =
    pageCount !== null && pageCount > 0
      ? pageCount
      : markdownBytes !== null && markdownBytes > 0
        ? Math.max(1, Math.round(markdownBytes / 2048))
        : DEFAULT_UNKNOWN_PAGES
  return Math.max(FALLBACK_FLOOR_MS[strategy], pages * DEFAULT_MS_PER_PAGE[strategy])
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
      ms: durationFromSamples(project, target.pageCount, target.markdownBytes),
      source: 'project',
      sampleCount: project.length,
    }
  }
  const global = samples.filter(
    (sample) => sample.strategy === target.strategy && sample.modelProfile === target.modelProfile,
  )
  if (global.length >= MIN_GLOBAL_SAMPLES) {
    return {
      ms: durationFromSamples(global, target.pageCount, target.markdownBytes),
      source: 'global',
      sampleCount: global.length,
    }
  }
  return {
    ms: fallbackDurationMs(target.strategy, target.pageCount, target.markdownBytes),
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
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  modelProfile: string
  schemaStabilised?: boolean
  pageCount: number | null
  markdownBytes: number | null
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
  for (const job of running) {
    const calibrated = calibrateForMeta(job.meta)
    const startedAt = job.dequeuedAt ?? job.createdAt
    const elapsed = Math.max(0, nowMs - startedAt)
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
    const finishAt = startAt + calibrated.ms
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
      perDocumentMs[candidate.documentId] = calibrated.ms
      if (sourceRank[calibrated.source] > sourceRank[calibrationSource]) {
        calibrationSource = calibrated.source
        sampleCount = calibrated.sampleCount
      } else if (calibrated.source === calibrationSource) {
        sampleCount = Math.max(sampleCount, calibrated.sampleCount)
      }
      const slotIdx = popEarliestSlot()
      const startAt = Math.max(nowMs, slots[slotIdx]!)
      firstStartAt = Math.min(firstStartAt, startAt)
      const finishAt = startAt + calibrated.ms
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

export function createExtractionQueueEstimator(deps: ExtractionQueueDependencies) {
  const now = deps.now ?? Date.now
  const readWorkflowMetadata = deps.readWorkflowMetadata ?? readExtractionWorkflowMetadata
  const readBatchMetadata = deps.readBatchMetadata ?? readBatchAttemptMetadata
  const readArtifactRaw =
    deps.readArtifactMetadata ?? ((ref: string) => canonicalPackageStore.readMetadata(ref))

  type CalibrationCache = {
    at: number
    samplesByWorkflowId: Map<string, CalibrationSample>
    observedWorkflowIds: Set<string>
    observedCompletedExtractions: Set<string>
  }

  const artifactCache = new Map<string, CanonicalPackageMetadata>()
  let modelListingCache: { at: number; listing: KeiExpModelListing | null } | null = null
  let calibrationCache: CalibrationCache | null = null
  let liveQueueCache: {
    at: number
    liveWorkflows: Awaited<ReturnType<ReturnType<ExtractionQueueDependencies['kei']>['listWorkflows']>>
    metadataByWorkflowId: ReadonlyMap<string, ExtractionWorkflowMetadata>
  } | null = null
  let liveQueueInFlight: Promise<{
    liveWorkflows: Awaited<ReturnType<ReturnType<ExtractionQueueDependencies['kei']>['listWorkflows']>>
    metadataByWorkflowId: ReadonlyMap<string, ExtractionWorkflowMetadata>
  }> | null = null
  let trackedLiveWorkflowIds = new Set<string>()
  const pendingDepartedWorkflowIds = new Set<string>()
  const trackedActiveBatchIds = new Set<string>()

  async function readModelListing(): Promise<KeiExpModelListing | null> {
    if (!deps.listModels) return null
    if (modelListingCache && now() - modelListingCache.at < CALIBRATION_TTL_MS) {
      return modelListingCache.listing
    }
    const listing = await deps.listModels().catch(() => null)
    modelListingCache = { at: now(), listing }
    return listing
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
    if (artifactCache.has(artifactReference)) return artifactCache.get(artifactReference)!
    const meta = await readArtifactRaw(artifactReference).catch(() => null)
    if (meta) {
      if (artifactCache.size >= MAX_METADATA_CACHE) {
        const oldest = artifactCache.keys().next().value
        if (oldest !== undefined) artifactCache.delete(oldest)
      }
      artifactCache.set(artifactReference, meta)
    }
    return meta
  }

  async function resolveArtifacts(references: Iterable<string>): Promise<Map<string, CanonicalPackageMetadata | null>> {
    const unique = [...new Set(references)]
    const entries = await Promise.all(
      unique.map(async (ref) => [ref, await readCachedArtifactMetadata(ref)] as const),
    )
    return new Map(entries)
  }

  async function ingestWorkflowTimings(
    cache: CalibrationCache,
    workflows: readonly WorkflowStatus[],
    knownMeta: ReadonlyMap<string, ExtractionWorkflowMetadata>,
    listing: KeiExpModelListing | null,
  ): Promise<void> {
    const timed: { workflowID: string; ms: number }[] = []
    for (const wf of workflows) {
      if (wf.status === 'PENDING' || wf.status === 'ENQUEUED' || wf.status === 'DELAYED') continue
      cache.observedWorkflowIds.add(wf.workflowID)
      if (wf.status !== 'SUCCESS') continue
      const ended = wf.completedAt ?? wf.updatedAt
      if (wf.dequeuedAt === undefined || ended === undefined) continue
      const ms = ended - wf.dequeuedAt
      if (ms > 0) timed.push({ workflowID: wf.workflowID, ms })
    }
    if (timed.length === 0) return

    const unknownIds = timed.map((item) => item.workflowID).filter((id) => !knownMeta.has(id))
    const fetchedMeta = unknownIds.length > 0 ? await readWorkflowMetadata(unknownIds) : new Map<string, ExtractionWorkflowMetadata>()
    const metaByWorkflow = new Map<string, ExtractionWorkflowMetadata>(fetchedMeta)
    for (const [id, meta] of knownMeta) metaByWorkflow.set(id, meta)

    const eligibleMeta: { workflowID: string; ms: number; meta: ExtractionWorkflowMetadata }[] = []
    for (const item of timed) {
      const rawMeta = metaByWorkflow.get(item.workflowID)
      // Calibrate strictly on single-attempt completed extractions, never on paused/failed/stopped or resumed attempts.
      if (!rawMeta || rawMeta.attemptOutcome !== 'COMPLETED' || rawMeta.attemptCount !== 1) continue
      eligibleMeta.push({ workflowID: item.workflowID, ms: item.ms, meta: rawMeta })
    }
    if (eligibleMeta.length === 0) return

    const artifacts = await resolveArtifacts(eligibleMeta.map((item) => item.meta.artifactReference))
    for (const item of eligibleMeta) {
      const meta = normalizeMetaProfile(item.meta, listing)
      const pkg = artifacts.get(meta.artifactReference) ?? null
      cache.samplesByWorkflowId.set(item.workflowID, {
        batchExtractionId: meta.batchExtractionId,
        projectContextId: meta.projectContextId,
        schemaRevisionId: meta.schemaRevisionId,
        strategy: meta.strategy,
        modelProfile: meta.modelProfile,
        ms: item.ms,
        pageCount: pkg?.pageCount ?? null,
        markdownBytes: pkg?.markdownBytes ?? null,
      })
    }
  }

  async function acquireCalibrationWorkflows(
    cache: CalibrationCache,
    workflowIds: readonly string[],
    knownMeta: ReadonlyMap<string, ExtractionWorkflowMetadata>,
    listing: KeiExpModelListing | null,
  ): Promise<void> {
    const missingIds = [...new Set(workflowIds)].filter((id) => !cache.observedWorkflowIds.has(id))
    if (missingIds.length === 0) return
    const rows = await deps.kei().listWorkflows({
      workflowIDs: missingIds,
      loadInput: false,
      loadOutput: false,
    })
    await ingestWorkflowTimings(cache, rows, knownMeta, listing)
    const returnedIds = new Set(rows.map((wf) => wf.workflowID))
    for (const id of missingIds) {
      if (!returnedIds.has(id)) cache.observedWorkflowIds.add(id)
    }
  }

  async function observeBatchCompletions(
    cache: CalibrationCache,
    batchAttemptMeta: ReadonlyMap<string, ExtractionWorkflowMetadata>,
    listing: KeiExpModelListing | null,
  ): Promise<void> {
    const completedWorkflowIds: string[] = []
    const completedMetaByWorkflowId = new Map<string, ExtractionWorkflowMetadata>()
    for (const meta of batchAttemptMeta.values()) {
      if (meta.attemptOutcome === 'COMPLETED' && meta.attemptCount === 1) {
        if (cache.observedWorkflowIds.has(meta.workflowId)) {
          cache.observedCompletedExtractions.add(meta.extractionId)
        } else {
          completedWorkflowIds.push(meta.workflowId)
          completedMetaByWorkflowId.set(meta.workflowId, meta)
        }
      } else if (meta.attemptOutcome !== null) {
        cache.observedCompletedExtractions.add(meta.extractionId)
      }
    }
    if (completedWorkflowIds.length === 0) return
    await acquireCalibrationWorkflows(cache, completedWorkflowIds, completedMetaByWorkflowId, listing)
    for (const meta of completedMetaByWorkflowId.values()) {
      if (cache.observedWorkflowIds.has(meta.workflowId)) {
        cache.observedCompletedExtractions.add(meta.extractionId)
      }
    }
    if (
      liveQueueCache &&
      completedWorkflowIds.some((id) => liveQueueCache!.liveWorkflows.some((wf) => wf.workflowID === id))
    ) {
      liveQueueCache = null
    }
  }

  async function ensureCalibrationCache(listing: KeiExpModelListing | null): Promise<CalibrationCache> {
    if (calibrationCache && now() - calibrationCache.at < CALIBRATION_TTL_MS) {
      return calibrationCache
    }
    const completed = await deps.kei().listWorkflows({
      workflowName: KEI_EXTRACT_WORKFLOW,
      status: 'SUCCESS',
      queueName: [KEI_QUEUE.extract],
      sortDesc: true,
      limit: SAMPLE_SIZE,
      loadInput: false,
      loadOutput: false,
    })
    const cache: CalibrationCache = {
      at: now(),
      samplesByWorkflowId: new Map(),
      observedWorkflowIds: new Set(),
      observedCompletedExtractions: new Set(),
    }
    await ingestWorkflowTimings(cache, completed, new Map(), listing)
    calibrationCache = cache
    return cache
  }

  async function readBaseLiveQueue() {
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
        const currentLiveIds = new Set(liveWorkflows.map((wf) => wf.workflowID))
        for (const id of trackedLiveWorkflowIds) {
          if (!currentLiveIds.has(id)) pendingDepartedWorkflowIds.add(id)
        }
        trackedLiveWorkflowIds = currentLiveIds
        const metadataByWorkflowId = await readWorkflowMetadata(liveWorkflows.map((wf) => wf.workflowID))
        liveQueueCache = { at: now(), liveWorkflows, metadataByWorkflowId }
        return { liveWorkflows, metadataByWorkflowId }
      })().finally(() => {
        liveQueueInFlight = null
      })
    }
    return liveQueueInFlight
  }

  async function readLiveQueueState(extraMetadata: readonly ExtractionWorkflowMetadata[] = []) {
    const listing = await readModelListing()
    const [{ liveWorkflows, metadataByWorkflowId: baseMeta }, cache] = await Promise.all([
      readBaseLiveQueue(),
      ensureCalibrationCache(listing),
    ])
    if (pendingDepartedWorkflowIds.size > 0) {
      const departed = [...pendingDepartedWorkflowIds]
      pendingDepartedWorkflowIds.clear()
      await acquireCalibrationWorkflows(cache, departed, new Map(), listing)
    }
    const metadataByWorkflowId = new Map<string, ExtractionWorkflowMetadata>()
    for (const [workflowId, meta] of baseMeta) {
      metadataByWorkflowId.set(workflowId, normalizeMetaProfile(meta, listing))
    }
    for (const meta of extraMetadata) {
      if (!metadataByWorkflowId.has(meta.workflowId)) {
        metadataByWorkflowId.set(meta.workflowId, normalizeMetaProfile(meta, listing))
      }
    }
    const artifactRefs = [
      ...[...metadataByWorkflowId.values()].map((m) => m.artifactReference),
      ...extraMetadata.map((m) => m.artifactReference),
    ]
    return {
      liveWorkflows,
      cache,
      samples: [...cache.samplesByWorkflowId.values()],
      metadataByWorkflowId,
      artifactRefs,
      listing,
    }
  }

  async function estimatePreStart(input: {
    projectContextId: string
    schemaRevisionId: string
    strategy: ExtractionStrategy
    modelProfile?: string
    requestedModels?: ExtractionModelChoice | null
    schemaStabilised: boolean
    documents: readonly { sourceDocumentId: string; artifactReference: string }[]
  }): Promise<BatchExtractionEstimateResponse> {
    const docArtifacts = await resolveArtifacts(input.documents.map((d) => d.artifactReference))
    const totalPages = input.documents.reduce(
      (sum, doc) => sum + (docArtifacts.get(doc.artifactReference)?.pageCount ?? 0),
      0,
    )
    const { liveWorkflows, samples, metadataByWorkflowId, artifactRefs, listing } = await readLiveQueueState()
    const resolvedProfile =
      input.requestedModels !== undefined && listing !== null
        ? resolveModelProfile(input.requestedModels, listing)
        : input.modelProfile ?? resolveModelProfile(input.requestedModels ?? null, listing)
    const artifactMetaByRef = await resolveArtifacts([
      ...artifactRefs,
      ...input.documents.map((d) => d.artifactReference),
    ])
    const candidates: CandidateDocument[] = input.documents.map((doc) => {
      const pkg = artifactMetaByRef.get(doc.artifactReference) ?? null
      return {
        documentId: doc.sourceDocumentId,
        projectContextId: input.projectContextId,
        schemaRevisionId: input.schemaRevisionId,
        strategy: input.strategy,
        modelProfile: resolvedProfile,
        schemaStabilised: input.schemaStabilised,
        pageCount: pkg?.pageCount ?? null,
        markdownBytes: pkg?.markdownBytes ?? null,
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

    const batchAttemptMeta = await readBatchMetadata(targets.map((target) => target.batchExtractionId))
    for (const target of targets) trackedActiveBatchIds.add(target.batchExtractionId)

    const { liveWorkflows, cache, metadataByWorkflowId, artifactRefs, listing } = await readLiveQueueState([
      ...batchAttemptMeta.values(),
    ])
    await observeBatchCompletions(cache, batchAttemptMeta, listing)
    const samples = [...cache.samplesByWorkflowId.values()]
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
    if (calibrationCache && now() - calibrationCache.at < CALIBRATION_TTL_MS) {
      const cache = calibrationCache
      const settledUnobserved = batches.filter(
        (batch) =>
          batch.executionStatus !== 'QUEUED' &&
          batch.executionStatus !== 'RUNNING' &&
          batch.members.some(
            (member) =>
              member.executionStatus === 'COMPLETED' &&
              !cache.observedCompletedExtractions.has(member.extractionId),
          ),
      )
      if (settledUnobserved.length > 0) {
        const selected: BatchExtractionSnapshot[] = []
        let untrackedCount = 0
        for (const batch of settledUnobserved) {
          if (trackedActiveBatchIds.has(batch.batchExtractionId)) {
            selected.push(batch)
          } else if (untrackedCount < MAX_UNTRACKED_SETTLED_BATCHES) {
            selected.push(batch)
            untrackedCount += 1
          }
        }
        if (selected.length > 0) {
          const [settledMeta, listing] = await Promise.all([
            readBatchMetadata(selected.map((batch) => batch.batchExtractionId)),
            readModelListing(),
          ])
          await observeBatchCompletions(cache, settledMeta, listing)
          for (const batch of selected) {
            for (const member of batch.members) {
              if (member.executionStatus === 'COMPLETED' && !settledMeta.has(member.extractionId)) {
                cache.observedCompletedExtractions.add(member.extractionId)
              }
            }
            const allObserved = batch.members.every(
              (member) =>
                member.executionStatus !== 'COMPLETED' ||
                cache.observedCompletedExtractions.has(member.extractionId),
            )
            if (allObserved) trackedActiveBatchIds.delete(batch.batchExtractionId)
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

/** Process-wide shared estimator (5-minute calibration cache, bounded artifact metadata cache, 2-second live queue share). */
export const extractionQueueEstimator = createExtractionQueueEstimator({
  kei: () => studioDbos().kei,
  listModels: () => keiExpClient.listModels(),
})

export function databaseUnavailable(cause: unknown): boolean {
  return cause instanceof Error && /not launched DBOS/i.test(cause.message)
}

export type ExtractionQueueEstimator = ReturnType<typeof createExtractionQueueEstimator>
export type { Database }
