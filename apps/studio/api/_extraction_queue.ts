import type { DBOSClient, WorkflowStatus } from '@dbos-inc/dbos-sdk'
import type { Database, ModelConfigurationStore } from 'db'
import {
  canonicalPackageStore,
  db as defaultDb,
  readRunningBatchIdsForProjects,
} from 'db'
import type { CanonicalPackageMetadata } from '../../../packages/db/src/artifact-store.js'
import {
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
import type { BatchExtractionSnapshot } from 'extraction'
import {
  batchSelectionExists,
  batchSelectionId,
} from '../../../packages/extraction/src/postgres-batches.js'
import type { ExtractionStrategy } from '../shared/extraction.contract.js'
import type {
  BatchExtractionCalibrationSource,
  BatchExtractionEstimateBasis,
  BatchExtractionEstimateResponse,
  BatchExtractionLiveEstimate,
} from '../shared/batchExtraction.contract.js'
import { studioDbos } from '../server/dbos.js'
import { persistenceUnavailable } from './_http.js'
import { modelConfigurations } from './_model_config.js'

/** How many completed `kei-extract` workflows calibrate estimates, and how few still fall back. */
const SAMPLE_SIZE = 100
const MIN_GLOBAL_SAMPLES = 3
const MIN_PROJECT_SAMPLES = 2
/** Five-minute TTL for historical calibration, matching `_conversion_queue.ts`. */
export const CALIBRATION_TTL_MS = 5 * 60 * 1000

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

const INACTIVE_DURABLE_STATUSES = new Set(['PAUSED', 'STOPPED', 'FAILED', 'COMPLETED'])
const ACTIVE_MEMBER_STATUSES = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])

export type CalibrationSample = Readonly<{
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  modelProfile: string
  ms: number
  pageCount: number | null
  markdownBytes: number | null
}>

export type EstimateTarget = Readonly<{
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
 * exact/trial match -> project match -> global `(strategy, modelProfile)` (>= 3 samples) -> static fallback.
 */
export function calibrateDuration(
  samples: readonly CalibrationSample[],
  target: EstimateTarget,
): CalibratedDuration {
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
  readWorkflowMetadata?: typeof readExtractionWorkflowMetadata
  readBatchMetadata?: typeof readBatchAttemptMetadata
  readArtifactMetadata?: (artifactReference: string) => Promise<CanonicalPackageMetadata | null>
  readRunningBatches?: (researcherAccountId: string, projectIds: readonly string[]) => Promise<ReadonlyMap<string, string>>
  now?: () => number
}>

export function createExtractionQueueEstimator(deps: ExtractionQueueDependencies) {
  const now = deps.now ?? Date.now
  const readWorkflowMetadata = deps.readWorkflowMetadata ?? readExtractionWorkflowMetadata
  const readBatchMetadata = deps.readBatchMetadata ?? readBatchAttemptMetadata
  const readArtifactRaw =
    deps.readArtifactMetadata ?? ((ref: string) => canonicalPackageStore.readMetadata(ref))
  const readRunningBatches =
    deps.readRunningBatches ??
    ((researcherAccountId: string, projectIds: readonly string[]) =>
      readRunningBatchIdsForProjects(researcherAccountId, projectIds, defaultDb))

  const artifactCache = new Map<string, CanonicalPackageMetadata>()
  let calibrationCache: { at: number; samples: readonly CalibrationSample[] } | null = null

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

  async function calibrationSamples(): Promise<readonly CalibrationSample[]> {
    if (calibrationCache && now() - calibrationCache.at < CALIBRATION_TTL_MS) {
      return calibrationCache.samples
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
    const timed = completed.flatMap((wf) => {
      const ended = wf.completedAt ?? wf.updatedAt
      if (wf.dequeuedAt === undefined || ended === undefined) return []
      const ms = ended - wf.dequeuedAt
      return ms > 0 ? [{ workflowID: wf.workflowID, ms }] : []
    })
    const metaByWorkflow = await readWorkflowMetadata(timed.map((item) => item.workflowID))
    const artifacts = await resolveArtifacts(
      [...metaByWorkflow.values()].map((meta) => meta.artifactReference),
    )
    const samples: CalibrationSample[] = []
    for (const item of timed) {
      const meta = metaByWorkflow.get(item.workflowID)
      if (!meta) continue
      const pkg = artifacts.get(meta.artifactReference) ?? null
      samples.push({
        projectContextId: meta.projectContextId,
        schemaRevisionId: meta.schemaRevisionId,
        strategy: meta.strategy,
        modelProfile: meta.modelProfile,
        ms: item.ms,
        pageCount: pkg?.pageCount ?? null,
        markdownBytes: pkg?.markdownBytes ?? null,
      })
    }
    calibrationCache = { at: now(), samples }
    return samples
  }

  async function readLiveQueueState(extraMetadata: readonly ExtractionWorkflowMetadata[] = []) {
    const [liveWorkflows, samples] = await Promise.all([
      deps.kei().listWorkflows({
        workflowName: KEI_EXTRACT_WORKFLOW,
        status: ['ENQUEUED', 'PENDING'],
        queueName: [KEI_QUEUE.extract],
        loadInput: false,
        loadOutput: false,
      }),
      calibrationSamples(),
    ])
    const metadataByWorkflowId = new Map(
      await readWorkflowMetadata(liveWorkflows.map((wf) => wf.workflowID)),
    )
    for (const meta of extraMetadata) {
      if (!metadataByWorkflowId.has(meta.workflowId)) metadataByWorkflowId.set(meta.workflowId, meta)
    }
    const artifactRefs = [
      ...[...metadataByWorkflowId.values()].map((m) => m.artifactReference),
      ...extraMetadata.map((m) => m.artifactReference),
    ]
    return { liveWorkflows, samples, metadataByWorkflowId, artifactRefs }
  }

  async function estimatePreStart(input: {
    projectContextId: string
    schemaRevisionId: string
    strategy: ExtractionStrategy
    modelProfile: string
    schemaStabilised: boolean
    documents: readonly { sourceDocumentId: string; artifactReference: string }[]
  }): Promise<BatchExtractionEstimateResponse> {
    const docArtifacts = await resolveArtifacts(input.documents.map((d) => d.artifactReference))
    const totalPages = input.documents.reduce(
      (sum, doc) => sum + (docArtifacts.get(doc.artifactReference)?.pageCount ?? 0),
      0,
    )
    const { liveWorkflows, samples, metadataByWorkflowId, artifactRefs } = await readLiveQueueState()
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
        modelProfile: input.modelProfile,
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

  async function estimateLiveBatches(
    batches: readonly BatchExtractionSnapshot[],
  ): Promise<{
    batchEstimates: ReadonlyMap<string, BatchExtractionLiveEstimate>
    memberEstimates: ReadonlyMap<string, BatchExtractionLiveEstimate>
  }> {
    const activeBatches = batches.filter(
      (batch) => batch.executionStatus === 'QUEUED' || batch.executionStatus === 'RUNNING',
    )
    const batchEstimates = new Map<string, BatchExtractionLiveEstimate>()
    const memberEstimates = new Map<string, BatchExtractionLiveEstimate>()
    if (activeBatches.length === 0) return { batchEstimates, memberEstimates }

    const batchAttemptMeta = await readBatchMetadata(activeBatches.map((batch) => batch.batchExtractionId))
    const { liveWorkflows, samples, metadataByWorkflowId, artifactRefs } = await readLiveQueueState([
      ...batchAttemptMeta.values(),
    ])
    const artifactMetaByRef = await resolveArtifacts(artifactRefs)
    const extraQueued = activeBatches.flatMap((batch) =>
      batch.members.flatMap((member) => {
        if (!ACTIVE_MEMBER_STATUSES.has(member.executionStatus)) return []
        const meta = batchAttemptMeta.get(member.extractionId)
        return meta
          ? [{ workflowId: meta.workflowId, extractionId: member.extractionId, createdAt: batch.createdAt.getTime(), meta }]
          : []
      }),
    )

    const nowMs = now()
    const computedAt = new Date(nowMs).toISOString()
    const sim = simulateExtractionQueue({
      nowMs,
      liveWorkflows,
      metadataByWorkflowId,
      samples,
      artifactMetaByRef,
      extraQueued,
    })

    for (const batch of activeBatches) {
      const activeSimJobs: SimulatedJob[] = []
      let hasPaused = false
      for (const member of batch.members) {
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
        batchEstimates.set(batch.batchExtractionId, {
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
        const estimatedTotalMs = Math.max(
          remainingMs,
          Math.round(nowMs + remainingMs - batch.createdAt.getTime()),
        )
        const queueAheadCount = Math.min(...activeSimJobs.map((job) => job.queueAheadCount))
        const basis: Exclude<BatchExtractionEstimateBasis, 'paused'> = activeSimJobs.some(
          (job) => job.basis === 'progress',
        )
          ? 'progress'
          : activeSimJobs.some((job) => job.basis === 'calibration')
            ? 'calibration'
            : 'fallback'
        batchEstimates.set(batch.batchExtractionId, {
          remainingMs,
          estimatedTotalMs,
          queueAheadCount,
          basis,
          computedAt,
        })
      }
    }

    return { batchEstimates, memberEstimates }
  }

  async function enrichRunningBatches(
    researcherAccountId: string,
    projectContexts: readonly { projectContextId: string; summary: { runningBatch: unknown } }[],
  ): Promise<ReadonlyMap<string, { estimatedCompletionAt: string | null; estimateBasis: BatchExtractionEstimateBasis }>> {
    const result = new Map<string, { estimatedCompletionAt: string | null; estimateBasis: BatchExtractionEstimateBasis }>()
    const runningProjectIds = projectContexts
      .filter((project) => project.summary.runningBatch !== null)
      .map((project) => project.projectContextId)
    if (runningProjectIds.length === 0) return result

    const batchIdByProject = await readRunningBatches(researcherAccountId, runningProjectIds)
    const batchIds = [...new Set(batchIdByProject.values())]
    if (batchIds.length === 0) return result

    const batchAttemptMeta = await readBatchMetadata(batchIds)
    const { liveWorkflows, samples, metadataByWorkflowId, artifactRefs } = await readLiveQueueState([
      ...batchAttemptMeta.values(),
    ])
    const artifactMetaByRef = await resolveArtifacts(artifactRefs)
    const extraQueued = [...batchAttemptMeta.values()]
      .filter((meta) => ACTIVE_MEMBER_STATUSES.has(meta.durableStatus))
      .map((meta) => ({
        workflowId: meta.workflowId,
        extractionId: meta.extractionId,
        createdAt: now(),
        meta,
      }))

    const nowMs = now()
    const sim = simulateExtractionQueue({
      nowMs,
      liveWorkflows,
      metadataByWorkflowId,
      samples,
      artifactMetaByRef,
      extraQueued,
    })

    const membersByBatch = new Map<string, ExtractionWorkflowMetadata[]>()
    for (const meta of batchAttemptMeta.values()) {
      if (!meta.batchExtractionId) continue
      const list = membersByBatch.get(meta.batchExtractionId) ?? []
      list.push(meta)
      membersByBatch.set(meta.batchExtractionId, list)
    }

    for (const [projectId, batchId] of batchIdByProject) {
      const members = membersByBatch.get(batchId) ?? []
      const activeJobs: SimulatedJob[] = []
      let hasPaused = false
      for (const member of members) {
        if (member.durableStatus === 'PAUSED') {
          hasPaused = true
          continue
        }
        if (!ACTIVE_MEMBER_STATUSES.has(member.durableStatus)) continue
        const job = sim.byExtractionId.get(member.extractionId)
        if (job) activeJobs.push(job)
      }
      if (activeJobs.length === 0 && hasPaused) {
        result.set(projectId, { estimatedCompletionAt: null, estimateBasis: 'paused' })
        continue
      }
      if (activeJobs.length > 0) {
        const remainingMs = Math.max(...activeJobs.map((job) => job.remainingMs))
        const basis: Exclude<BatchExtractionEstimateBasis, 'paused'> = activeJobs.some(
          (job) => job.basis === 'progress',
        )
          ? 'progress'
          : activeJobs.some((job) => job.basis === 'calibration')
            ? 'calibration'
            : 'fallback'
        result.set(projectId, {
          estimatedCompletionAt: new Date(nowMs + remainingMs).toISOString(),
          estimateBasis: basis,
        })
      }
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
  | Readonly<{ replay: false; modelProfile: string }>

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
  return { replay: false, modelProfile: modelProfileKey(method.models) }
}

/** Process-wide shared estimator (5-minute calibration cache, bounded artifact metadata cache). */
export const extractionQueueEstimator = createExtractionQueueEstimator({
  kei: () => studioDbos().kei,
})

export function databaseUnavailable(cause: unknown): boolean {
  return cause instanceof Error && /not launched DBOS/i.test(cause.message)
}

export type ExtractionQueueEstimator = ReturnType<typeof createExtractionQueueEstimator>
export type { Database }
