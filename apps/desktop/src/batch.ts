import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BATCH_EXTRACTION_SELECTION_LIMIT, PILOT_BATCH_SELECTION_LIMIT } from 'extraction/batch'
import { isRecord, parseSavedSchemaDefinition, strategyOf } from 'extraction/schema'
import {
  buildDurableBatchExportPayload,
  DEFAULT_EXPORT_CHOICES,
  type DurableBatchExportMember,
  type DurableBatchExportSnapshot,
  type DurableExportFixed,
  type ExportChoices,
  type ExportFormat,
  type ExportPayload,
} from 'extraction-result-export'
import {
  batchCompareProjectionsResponseSchema,
  type BatchCompareProjectionsResponse,
  type ComparisonBasisDto,
} from '../../studio/shared/batchCompare.contract.ts'
import {
  batchExtractionEstimateResponseSchema,
  batchExtractionOpenResponseSchema,
  projectExtractionsResponseSchema,
  type BatchExtraction,
  type BatchExtractionEstimateResponse,
  type BatchExtractionMember,
  type LatestExtraction,
} from '../../studio/shared/batchExtraction.contract.ts'
import { canCompareBatchMember, diffBatchExtractions } from '../../studio/shared/batchComparison.ts'
import { schemaRevisionSchema, type SchemaRevision } from '../../studio/shared/schemaRevision.contract.ts'
import { normalizeLegacyTarget, sameCompatBaseUrl, type ModelConfig, type Target } from './connections.ts'
import { validateExecutableDefinition, type DefinitionStore } from './definition.ts'
import type { DurableStore } from './durable.ts'
import { buildValidatedOptions, computeBatchSelectionDigest, type Engine } from './engine.ts'
import { displayName, type Library } from './library.ts'
import { durableStatusOf, fingerprint, type Inputs, type Queue } from './queue.ts'

export const batchTables = `
CREATE TABLE IF NOT EXISTS batch_extraction(
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  schemaRevisionId TEXT NOT NULL REFERENCES schema_revision(id) ON DELETE CASCADE,
  strategy TEXT NOT NULL CHECK(strategy IN ('ARTICLE','CATALOG')),
  trial INTEGER NOT NULL DEFAULT 0 CHECK(trial IN (0,1)),
  selectionDigest TEXT NOT NULL,
  createdAt TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS batch_extraction_project_digest ON batch_extraction(projectId, selectionDigest);
CREATE INDEX IF NOT EXISTS batch_extraction_project_created ON batch_extraction(projectId, createdAt);
CREATE TABLE IF NOT EXISTS batch_extraction_member(
  batchId TEXT NOT NULL REFERENCES batch_extraction(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  extractionId TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  sourceDocumentId TEXT NOT NULL REFERENCES document(id) ON DELETE CASCADE,
  sourceRevisionId TEXT NOT NULL REFERENCES source_revision(id) ON DELETE CASCADE,
  PRIMARY KEY(batchId, ordinal),
  UNIQUE(batchId, extractionId),
  UNIQUE(batchId, sourceDocumentId)
) STRICT;
CREATE INDEX IF NOT EXISTS batch_member_extraction ON batch_extraction_member(extractionId);
CREATE TABLE IF NOT EXISTS project_pin(
  projectId TEXT PRIMARY KEY REFERENCES project ON DELETE CASCADE,
  pinnedAt TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS source_ingestion(
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  name TEXT NOT NULL,
  sourcePath TEXT NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '' CHECK(sha256='' OR length(sha256)=64),
  layout TEXT NOT NULL DEFAULT 'single' CHECK(layout IN ('single','spread')),
  ocr INTEGER NOT NULL DEFAULT 0 CHECK(ocr IN (0,1)),
  ocrModel TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','parsing','succeeded','failed')),
  sourceDocumentId TEXT REFERENCES document(id) ON DELETE SET NULL,
  errorCode TEXT,
  errorMessage TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS source_ingestion_project ON source_ingestion(projectId, createdAt);
`

export type ProjectExtractionsList = ReturnType<typeof projectExtractionsResponseSchema.parse>
export type OpenBatchResult = ReturnType<typeof batchExtractionOpenResponseSchema.parse>

export type OpenBatchInput = {
  projectId: string
  schemaRevisionId: string
  strategy: 'ARTICLE' | 'CATALOG'
  sourceDocumentIds: readonly string[]
  force?: boolean
  trial?: boolean
  method?: unknown
  startPage?: number | null
  catalogConcurrency?: number
  target: Target
  reasoningTarget?: Target
}

export type ExportBatchMemberPin = {
  extractionId: string
  snapshotVersion?: number
  feedbackVersion?: number
}

type BatchRow = {
  id: string
  projectId: string
  schemaRevisionId: string
  extractionSchemaId: string
  extractionSchemaName: string
  schemaRevisionNumber: number
  strategy: 'ARTICLE' | 'CATALOG'
  trial: number
  selectionDigest: string
  createdAt: string
}

type MemberQueryRow = {
  batchId: string
  ordinal: number
  extractionId: string
  sourceDocumentId: string
  sourceRevisionId: string
  state: string
  intent: string
  version: number
  pageCount: number
  workerMs: number | null
  epoch: number
}

type PartCounts = {
  savedCount: number
  missingCount: number
}

type FinalizedCut = {
  snapshotVersion: number
  feedbackVersion: number
  createdAt: string
  schemaRevisionId: string
}

function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

function batchExecutionStatus(members: readonly BatchExtractionMember[]): BatchExtraction['executionStatus'] {
  if (members.length === 0) return 'COMPLETED'
  let allQueued = true
  let anyQueued = false
  for (const member of members) {
    if (
      member.executionStatus === 'RUNNING' ||
      member.executionStatus === 'PAUSING' ||
      member.executionStatus === 'STOPPING'
    ) {
      return 'RUNNING'
    }
    if (member.executionStatus === 'QUEUED') {
      anyQueued = true
    } else {
      allQueued = false
    }
  }
  if (allQueued) return 'QUEUED'
  if (anyQueued) return 'RUNNING'
  return 'COMPLETED'
}

function toSchemaRevisionDto(rev: ReturnType<DefinitionStore['getSchemaRevision']>): SchemaRevision | null {
  try {
    const def = parseSavedSchemaDefinition(rev.definition)
    return schemaRevisionSchema.parse({
      schemaRevisionId: rev.schemaRevisionId,
      extractionSchemaId: rev.extractionSchemaId,
      revisionNumber: rev.revisionNumber,
      origin: rev.origin,
      createdAt: rev.createdAt,
      stabilisedAt: rev.stabilisedAt,
      recordDescription: def.recordDescription,
      recordScope: def.recordScope,
      schemaNodes: def.schemaNodes,
    })
  } catch {
    return null
  }
}

export class BatchStore {
  constructor(
    private readonly q: Queue,
    private readonly library: Library,
    private readonly definitions: DefinitionStore,
    private readonly durable: DurableStore,
    private readonly engine: Engine,
  ) {
    this.q.write(() => this.q.db.exec(batchTables))
  }

  private assertProject(projectId: string) {
    if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) {
      throw Error('unknown_project')
    }
  }

  private partCountsForJobs(jobIds: readonly string[]): Map<string, PartCounts> {
    const out = new Map<string, PartCounts>()
    if (jobIds.length === 0) return out
    const unique = [...new Set(jobIds)]
    const placeholders = unique.map(() => '?').join(',')
    const rows = this.q.db
      .prepare(
        `SELECT job,
          count(*) FILTER (
            WHERE json_extract(body,'$.processing')='saved'
              AND coalesce(json_extract(body,'$.lineage[0]'),'')<>'native-empty-reconciled'
          ) AS savedCount,
          count(*) FILTER (
            WHERE json_extract(body,'$.processing')='absent'
              AND coalesce(json_extract(body,'$.lineage[0]'),'')<>'native-empty-reconciled'
          ) AS missingCount
        FROM part
        WHERE job IN (${placeholders}) AND until IS NULL AND path LIKE '["snapshot","values",%'
        GROUP BY job`,
      )
      .all(...unique)
    for (const row of rows) {
      out.set(String(row.job), {
        savedCount: Number(row.savedCount ?? 0),
        missingCount: Number(row.missingCount ?? 0),
      })
    }
    return out
  }

  private currentReviewsForJobs(jobIds: readonly string[]): Map<string, FinalizedCut> {
    const out = new Map<string, FinalizedCut>()
    if (jobIds.length === 0) return out
    const hasFin = !!this.q.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='finalization'")
      .get()
    if (!hasFin) return out
    const unique = [...new Set(jobIds)]
    const placeholders = unique.map(() => '?').join(',')
    // For each job, find its latest finalized cut on its head version `j.version` whose revision
    // is at least the maximum correction revision at or before `j.version`.
    const rows = this.q.db
      .prepare(
        `SELECT j.id AS jobId,
          f.version AS snapshotVersion,
          f.revision AS feedbackVersion,
          f.createdAt AS createdAt,
          json_extract(s.inputs, '$.schemaRevisionId') AS schemaRevisionId
        FROM job j
        JOIN finalization f ON f.job=j.id AND f.version=j.version
        JOIN checkpoint c ON c.job=j.id AND c.version=f.version
        JOIN selection s ON s.job=j.id AND s.id=c.selection
        WHERE j.id IN (${placeholders})
          AND j.version > 0
          AND f.revision = (
            SELECT max(f2.revision) FROM finalization f2 WHERE f2.job=j.id AND f2.version=j.version
          )
          AND f.revision >= coalesce(
            (SELECT max(cor.revision) FROM correction cor WHERE cor.job=j.id AND cor.version<=j.version),
            0
          )`,
      )
      .all(...unique)
    for (const row of rows) {
      if (typeof row.schemaRevisionId !== 'string' || !row.schemaRevisionId) continue
      out.set(String(row.jobId), {
        snapshotVersion: Number(row.snapshotVersion),
        feedbackVersion: Number(row.feedbackVersion),
        createdAt: String(row.createdAt),
        schemaRevisionId: row.schemaRevisionId,
      })
    }
    return out
  }

  private hydrateBatches(batchRows: readonly BatchRow[]): BatchExtraction[] {
    if (batchRows.length === 0) return []
    const batchIds = batchRows.map(b => b.id)
    const placeholders = batchIds.map(() => '?').join(',')
    const memberRows = this.q.db
      .prepare(
        `SELECT m.batchId, m.ordinal, m.extractionId, m.sourceDocumentId, m.sourceRevisionId,
          j.state, j.intent, j.version, j.epoch, d.pageCount,
          json_extract(c.header, '$.workerMs') AS workerMs
        FROM batch_extraction_member m
        JOIN job j ON j.id=m.extractionId
        JOIN document d ON d.id=m.sourceDocumentId
        LEFT JOIN checkpoint c ON c.job=j.id AND c.version=j.version
        WHERE m.batchId IN (${placeholders})
        ORDER BY m.batchId, m.ordinal ASC`,
      )
      .all(...batchIds) as unknown as MemberQueryRow[]

    const jobIds = memberRows.map(m => String(m.extractionId))
    const partCounts = this.partCountsForJobs(jobIds)
    const currentReviews = this.currentReviewsForJobs(jobIds)

    const membersByBatch = new Map<string, MemberQueryRow[]>()
    for (const m of memberRows) {
      const bid = String(m.batchId)
      let list = membersByBatch.get(bid)
      if (!list) {
        list = []
        membersByBatch.set(bid, list)
      }
      list.push(m)
    }

    return batchRows.map(row => {
      const rawMembers = membersByBatch.get(row.id) ?? []
      const members: BatchExtractionMember[] = rawMembers.map(m => {
        const extractionId = String(m.extractionId)
        const state = String(m.state) as Parameters<typeof durableStatusOf>[0]['state']
        const intent = String(m.intent) as Parameters<typeof durableStatusOf>[0]['intent']
        const version = Number(m.version)
        const counts = partCounts.get(extractionId) ?? { savedCount: 0, missingCount: 0 }
        const rev = currentReviews.get(extractionId)
        const currentReview =
          rev && rev.schemaRevisionId === row.schemaRevisionId
            ? {
                snapshotVersion: rev.snapshotVersion,
                feedbackVersion: rev.feedbackVersion,
                createdAt: rev.createdAt,
                schemaRevisionId: rev.schemaRevisionId,
              }
            : null
        return {
          extractionId,
          sourceDocumentId: String(m.sourceDocumentId),
          sourceRepresentationRevisionId: String(m.sourceRevisionId),
          executionStatus: durableStatusOf({ state, intent }),
          completed: state === 'complete',
          reviewable: version > 0 && counts.savedCount > 0,
          missingCount: counts.missingCount,
          currentReview,
        }
      })
      // Desktop runs one job at a time. Only extrapolate while this batch owns
      // the worker and its completed members yielded uninterrupted timing samples.
      const current = rawMembers.find(m => m.state === 'running' && m.intent === 'RUN' && m.epoch === 1)
      const elapsed = current && this.q.runningMs(current.extractionId)
      const samples = rawMembers.filter(m => m.state === 'complete' && m.workerMs && m.workerMs > 0 && m.pageCount > 0)
      const pending = rawMembers.filter(m => m.intent === 'RUN' && (m.state === 'queued' || m.state === 'running'))
      let estimate: BatchExtraction['estimate']
      if (current && elapsed !== undefined && samples.length && pending.every(m => m.pageCount > 0 && m.epoch <= 1)) {
        const rate = median(samples.map(m => m.workerMs! / m.pageCount))
        const remainingMs = Math.round(pending.reduce((sum, m) =>
          sum + Math.max(0, rate * m.pageCount - (m === current ? elapsed : 0)), 0))
        estimate = {
          remainingMs, estimatedTotalMs: null, basis: 'progress', computedAt: new Date().toISOString(), queueAheadCount: 0,
        }
      }
      return {
        ...(estimate && { estimate }),
        batchExtractionId: row.id,
        projectContextId: row.projectId,
        schemaRevisionId: row.schemaRevisionId,
        extractionSchemaId: row.extractionSchemaId,
        extractionSchemaName: row.extractionSchemaName,
        schemaRevisionNumber: row.schemaRevisionNumber,
        strategy: row.strategy,
        executionStatus: batchExecutionStatus(members),
        createdAt: row.createdAt,
        trial: row.trial === 1,
        members,
      }
    })
  }

  readBatch(batchId: string, projectId?: string): BatchExtraction {
    const row = this.q.db
      .prepare(
        `SELECT b.id, b.projectId, b.schemaRevisionId, sr.extractionSchemaId,
          es.name AS extractionSchemaName, sr.revisionNumber AS schemaRevisionNumber,
          b.strategy, b.trial, b.selectionDigest, b.createdAt
        FROM batch_extraction b
        JOIN schema_revision sr ON sr.id=b.schemaRevisionId
        JOIN extraction_schema es ON es.id=sr.extractionSchemaId
        WHERE b.id=?`,
      )
      .get(batchId) as unknown as BatchRow | undefined
    if (!row || (projectId !== undefined && row.projectId !== projectId)) {
      throw Error('unknown_batch')
    }
    return this.hydrateBatches([row])[0]!
  }

  listProjectExtractions(projectId: string, limit = 50): ProjectExtractionsList {
    this.assertProject(projectId)
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    const batchRows = this.q.db
      .prepare(
        `SELECT b.id, b.projectId, b.schemaRevisionId, sr.extractionSchemaId,
          es.name AS extractionSchemaName, sr.revisionNumber AS schemaRevisionNumber,
          b.strategy, b.trial, b.selectionDigest, b.createdAt
        FROM batch_extraction b
        JOIN schema_revision sr ON sr.id=b.schemaRevisionId
        JOIN extraction_schema es ON es.id=sr.extractionSchemaId
        WHERE b.projectId=?
        ORDER BY b.createdAt DESC, b.rowid DESC
        LIMIT ?`,
      )
      .all(projectId, boundedLimit) as unknown as BatchRow[]

    const batchExtractions = this.hydrateBatches(batchRows)

    const jobRows = this.q.db
      .prepare(
        `SELECT j.id AS extractionId, j.source AS sourceRevisionId, j.state, j.version, j.createdAt,
          r.documentId AS sourceDocumentId,
          json_extract(s.inputs, '$.schemaRevisionId') AS schemaRevisionId,
          m.batchId AS batchExtractionId
        FROM job j
        JOIN selection s ON s.job=j.id AND s.id=j.selection
        JOIN source_revision r ON r.id=j.source
        LEFT JOIN batch_extraction_member m ON m.extractionId=j.id
        WHERE j.project=?
        ORDER BY j.rowid DESC`,
      )
      .all(projectId) as Array<{
      extractionId: string
      sourceRevisionId: string
      state: string
      version: number
      createdAt: string
      sourceDocumentId: string
      schemaRevisionId: string | null
      batchExtractionId: string | null
    }>

    const allJobIds = jobRows.map(r => String(r.extractionId))
    const currentReviews = this.currentReviewsForJobs(allJobIds)

    const seenNewest = new Set<string>()
    const seenLatest = new Set<string>()
    const seenReviewed = new Set<string>()
    const newestExtractionIds: string[] = []
    const latestExtractions: LatestExtraction[] = []
    const reviewedExtractions: LatestExtraction[] = []

    for (const row of jobRows) {
      const sourceDocumentId = String(row.sourceDocumentId)
      const extractionId = String(row.extractionId)
      if (!seenNewest.has(sourceDocumentId)) {
        seenNewest.add(sourceDocumentId)
        newestExtractionIds.push(extractionId)
      }
      if (typeof row.schemaRevisionId !== 'string' || !row.schemaRevisionId) continue
      const rev = currentReviews.get(extractionId)
      const completed = row.state === 'complete'
      const entry: LatestExtraction = {
        sourceDocumentId,
        extractionId,
        schemaRevisionId: row.schemaRevisionId,
        sourceRepresentationRevisionId: String(row.sourceRevisionId),
        batchExtractionId: typeof row.batchExtractionId === 'string' ? row.batchExtractionId : null,
        createdAt: String(row.createdAt),
        completed,
        review: rev ? { snapshotVersion: rev.snapshotVersion, feedbackVersion: rev.feedbackVersion } : null,
      }
      if ((completed || rev !== undefined) && !seenLatest.has(sourceDocumentId)) {
        seenLatest.add(sourceDocumentId)
        latestExtractions.push(entry)
      }
      const reviewedKey = rev ? `${sourceDocumentId}\0${rev.schemaRevisionId}` : null
      if (rev !== undefined && reviewedKey && !seenReviewed.has(reviewedKey)) {
        seenReviewed.add(reviewedKey)
        reviewedExtractions.push({
          ...entry,
          schemaRevisionId: rev.schemaRevisionId,
        })
      }
    }

    return projectExtractionsResponseSchema.parse({
      batchExtractions,
      latestExtractions,
      reviewedExtractions,
      newestExtractionIds,
    })
  }

  openBatchExtraction(
    input: OpenBatchInput,
    initialConfig?: ModelConfig,
    codexAccountFingerprint?: string,
    reasoningConfig?: ModelConfig,
    claudeAccountFingerprint?: string,
    epochs?: { codexAuthEpoch?: number; claudeAuthEpoch?: number },
  ): OpenBatchResult {
    this.assertProject(input.projectId)
    if (
      input.sourceDocumentIds.length === 0 ||
      input.sourceDocumentIds.length > BATCH_EXTRACTION_SELECTION_LIMIT ||
      new Set(input.sourceDocumentIds).size !== input.sourceDocumentIds.length
    ) {
      throw Error('invalid_batch_selection')
    }

    let revision: ReturnType<Library['schema']>
    try {
      revision = this.library.schema(input.schemaRevisionId)
    } catch {
      throw Error('unknown_schema')
    }
    if (revision.projectId !== input.projectId) throw Error('invalid_batch_selection')
    const schema = validateExecutableDefinition(revision.definition)
    const schemaStrategy = strategyOf(schema.recordScope)
    if (schemaStrategy !== input.strategy) throw Error('selection_invalid')

    const latestRev = this.q.db
      .prepare('SELECT id FROM schema_revision WHERE extractionSchemaId=? ORDER BY revisionNumber DESC LIMIT 1')
      .get(revision.extractionSchemaId)
    if (!latestRev || String(latestRev.id) !== revision.id) throw Error('stale_schema')

    const trial = !revision.approved
    if (trial && (input.trial === false || input.sourceDocumentIds.length > PILOT_BATCH_SELECTION_LIMIT)) {
      throw Error('schema_unapproved')
    }

    const currentSourcesByDoc = new Map(this.library.sources(input.projectId).map(s => [s.documentId, s]))
    const resolvedMembers = input.sourceDocumentIds.map(sourceDocumentId => {
      const src = currentSourcesByDoc.get(sourceDocumentId)
      if (!src) throw Error('invalid_batch_selection')
      return {
        sourceDocumentId: src.documentId,
        sourceRevisionId: src.id,
        sourceName: src.name,
        sourceSha256: src.sha256,
        sourceDigest: src.digest,
        generation: src.generation,
        incompletePages: Array.isArray(src.info.incompletePages)
          ? (src.info.incompletePages as number[])
          : [],
      }
    })

    let startPage: number | null = input.startPage ?? null
    let catalogConcurrency = input.catalogConcurrency
    let methodSettings: unknown
    if (isRecord(input.method) && isRecord(input.method.settings)) {
      const settings = input.method.settings
      methodSettings = settings
      if (
        startPage === null &&
        typeof settings.start_page === 'number' &&
        Number.isInteger(settings.start_page) &&
        settings.start_page >= 1
      ) {
        startPage = settings.start_page
      }
      if (
        catalogConcurrency === undefined &&
        typeof settings.catalogConcurrency === 'number' &&
        Number.isInteger(settings.catalogConcurrency) &&
        settings.catalogConcurrency >= 1 &&
        settings.catalogConcurrency <= 4
      ) {
        catalogConcurrency = settings.catalogConcurrency
      }
    }
    const distinctReasoning =
      input.reasoningTarget && !isDeepStrictEqual(input.reasoningTarget, input.target)
        ? input.reasoningTarget
        : undefined
    const effectiveBounds = distinctReasoning
      ? {
          contextTokens: Math.min(input.target.contextTokens, distinctReasoning.contextTokens),
          maxTokens: Math.min(input.target.maxTokens, distinctReasoning.maxTokens),
        }
      : input.target
    const effectiveConcurrency = input.strategy === 'CATALOG' ? (catalogConcurrency ?? 1) : 1
    const validatedOptions = buildValidatedOptions(
      input.strategy,
      undefined,
      methodSettings,
      startPage,
      effectiveBounds,
    )

    const selectionDigest = computeBatchSelectionDigest({
      projectId: input.projectId,
      schemaRevisionId: input.schemaRevisionId,
      strategy: input.strategy,
      sourceRevisionIds: resolvedMembers.map(m => m.sourceRevisionId),
      options: validatedOptions,
      targetId: input.target.id,
      target: input.target,
      ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
      startPage,
      catalogConcurrency: effectiveConcurrency,
    })
    // P4R2-14: Legacy v6 batch rows stored the connection-ID-only digest (without full target object).
    // Include that candidate digest for single-target lookups, then strictly verify every member's
    // current effective selection against ALL requested inputs before accepting replay (P4R2-15).
    const legacyV6Digest = !distinctReasoning
      ? computeBatchSelectionDigest({
          projectId: input.projectId,
          schemaRevisionId: input.schemaRevisionId,
          strategy: input.strategy,
          sourceRevisionIds: resolvedMembers.map(m => m.sourceRevisionId),
          options: validatedOptions,
          targetId: input.target.id,
          startPage,
          catalogConcurrency: effectiveConcurrency,
        })
      : null

    // Replay check BEFORE busy check so repeating an equal running selection replays cleanly.
    // Always verify EVERY member's current effective selection against all requested inputs (P4-10, P4R2-14, P4R2-15, P4R6-6).
    const sameBatchTarget = (a: Target | undefined, b: Target | undefined): boolean => {
      if (!a && !b) return true
      if (!a || !b) return false
      return (
        a.id === b.id &&
        a.provider === b.provider &&
        a.model === b.model &&
        sameCompatBaseUrl(a.provider, a.baseUrl, b.baseUrl) &&
        a.credential === b.credential &&
        a.contextTokens === b.contextTokens &&
        a.maxTokens === b.maxTokens
      )
    }
    const expectedSourceRevByDoc = new Map(resolvedMembers.map(m => [m.sourceDocumentId, m.sourceRevisionId]))
    if (!input.force) {
      // P4R3-13 + P4R6-6 + P4R7-4: First page through exact v7/legacy-v6 digest candidates (fast indexed path),
      // then fall back to compatibility scanning within the same (projectId, schemaRevisionId, strategy)
      // strictly for recognized legacy serialization differences (e.g. unnormalized `%3b` vs `%3B` URLs).
      // EVERY candidate MUST match BOTH its immutable original admission selection (`ordinal = 1`) AND
      // its current effective selection across all inputs and provider targets, AND carry a recognized
      // compatible digest — so a batch originally admitted against Provider A and later changed to B
      // NEVER replays for a new unforced batch against B.
      const PAGE_SIZE = 50
      const expectedDocs = new Set(input.sourceDocumentIds)
      const checkedIds = new Set<string>()
      const sortedSourceRevs = resolvedMembers.map(m => m.sourceRevisionId).sort()
      const originalSelStmt = this.q.db.prepare(
        'SELECT inputs FROM selection WHERE job=? ORDER BY ordinal ASC LIMIT 1',
      )
      const checkpointSelectionsStmt = this.q.db.prepare(
        `SELECT DISTINCT s.id, s.inputs
         FROM checkpoint c
         JOIN selection s ON s.job = c.job AND s.id = c.selection
         WHERE c.job = ? AND c.version > ?`,
      )
      const matchesRequestedInputs = (selInputs: Inputs, expectedSrcRev: string): boolean => {
        if (selInputs.sourceRevisionId !== expectedSrcRev) return false
        if (selInputs.schemaRevisionId !== input.schemaRevisionId) return false
        if (selInputs.strategy !== input.strategy) return false
        const storedStartPage =
          typeof selInputs.startPage === 'number' && Number.isInteger(selInputs.startPage) ? selInputs.startPage : null
        if (storedStartPage !== startPage) return false
        const storedConcurrency =
          selInputs.strategy === 'CATALOG' ? (Number(selInputs.catalogConcurrency) || 1) : 1
        if (storedConcurrency !== effectiveConcurrency) return false
        if (!isDeepStrictEqual(selInputs.options ?? {}, validatedOptions)) return false
        const storedFields = normalizeLegacyTarget(selInputs.target)
        const storedReasoningRaw = normalizeLegacyTarget(selInputs.reasoningTarget)
        const storedReasoning =
          storedReasoningRaw && storedFields && !sameBatchTarget(storedReasoningRaw, storedFields)
            ? storedReasoningRaw
            : undefined
        return sameBatchTarget(storedFields, input.target) && sameBatchTarget(storedReasoning, distinctReasoning)
      }
      const rawBatchTargetPart = (raw: unknown, normalizeProvider: boolean) => {
        if (
          !isRecord(raw) ||
          typeof raw.id !== 'string' ||
          typeof raw.provider !== 'string' ||
          typeof raw.model !== 'string' ||
          typeof raw.baseUrl !== 'string' ||
          typeof raw.credential !== 'string'
        ) {
          return undefined
        }
        return {
          id: raw.id,
          provider: normalizeProvider && raw.provider === 'codex' ? 'codex-cli' : raw.provider,
          model: raw.model,
          baseUrl: raw.baseUrl,
          credential: raw.credential,
          ...(typeof raw.contextTokens === 'number' ? { contextTokens: raw.contextTokens } : {}),
          ...(typeof raw.maxTokens === 'number' ? { maxTokens: raw.maxTokens } : {}),
        }
      }
      const verifyCandidate = (batchId: string, storedDigest: string): OpenBatchResult | null => {
        if (checkedIds.has(batchId)) return null
        checkedIds.add(batchId)
        const replayed = this.readBatch(batchId, input.projectId)
        if (
          replayed.members.length !== expectedDocs.size ||
          !replayed.members.every(m => expectedDocs.has(m.sourceDocumentId))
        ) {
          return null
        }
        const origTargets: Array<{ rawTarget: unknown; rawReasoning: unknown }> = []
        const membersMatch = replayed.members.every(m => {
          try {
            const expectedSrcRev = expectedSourceRevByDoc.get(m.sourceDocumentId)
            if (!expectedSrcRev) return false
            const j = this.q.get(m.extractionId)
            if (!matchesRequestedInputs(j.inputs, expectedSrcRev)) return false
            const origRow = originalSelStmt.get(m.extractionId) as { inputs?: string } | undefined
            if (!origRow || typeof origRow.inputs !== 'string') return false
            const origInputs = JSON.parse(origRow.inputs) as Inputs
            if (!matchesRequestedInputs(origInputs, expectedSrcRev)) return false
            // 3. P4R8-2: Verify ALL checkpoint-producing selections since the job's effective clean
            //    restart boundary AND all selectionIds referenced by retained values in the latest
            //    snapshot so intermediate provider switches (e.g. A -> pause -> B complete -> back
            //    to A preserving B's values) NEVER replay as an A-only batch.
            const inputsCleanFloor =
              typeof j.inputs.cleanRestartAfterVersion === 'number' &&
              Number.isSafeInteger(j.inputs.cleanRestartAfterVersion) &&
              j.inputs.cleanRestartAfterVersion > 0
                ? j.inputs.cleanRestartAfterVersion
                : 0
            // Only treat a cleanRestartAfterVersion boundary as active once a fresh post-restart
            // checkpoint actually exists; otherwise retained pre-restart checkpoints still govern.
            const effectiveCleanFloor = inputsCleanFloor > 0 && j.version > inputsCleanFloor ? inputsCleanFloor : 0
            const cpSelRows = checkpointSelectionsStmt.all(m.extractionId, effectiveCleanFloor) as Array<{
              id?: string
              inputs?: string
            }>
            for (const cpSel of cpSelRows) {
              if (typeof cpSel.inputs !== 'string') return false
              const cpInputs = JSON.parse(cpSel.inputs) as Inputs
              if (!matchesRequestedInputs(cpInputs, expectedSrcRev)) return false
            }
            if (j.version > 0) {
              const latestPacket = this.q.latest(m.extractionId, j.version)
              if (!latestPacket) return false
              const checkedValueSels = new Set<string>()
              for (const val of latestPacket.snapshot.values) {
                const valSelId = typeof val?.selectionId === 'string' ? val.selectionId : ''
                if (!valSelId || checkedValueSels.has(valSelId)) continue
                checkedValueSels.add(valSelId)
                const valSel = this.q.selection(m.extractionId, valSelId)
                if (!valSel || !matchesRequestedInputs(valSel.inputs, expectedSrcRev)) return false
              }
            }
            origTargets.push({ rawTarget: origInputs.target, rawReasoning: origInputs.reasoningTarget })
            return true
          } catch {
            return false
          }
        })
        if (!membersMatch) return null
        const digestCompatible = (() => {
          if (storedDigest === selectionDigest) return true
          if (legacyV6Digest !== null && storedDigest === legacyV6Digest) return true
          if (origTargets.length === 0) return false
          const first = origTargets[0]!
          if (
            !origTargets.every(
              t => isDeepStrictEqual(t.rawTarget, first.rawTarget) && isDeepStrictEqual(t.rawReasoning, first.rawReasoning),
            )
          ) {
            return false
          }
          for (const normalizeProvider of [false, true]) {
            const rawFields = rawBatchTargetPart(first.rawTarget, normalizeProvider)
            if (!rawFields) continue
            const rawReasoningCand = rawBatchTargetPart(first.rawReasoning, normalizeProvider)
            const rawDistinctReasoning =
              rawReasoningCand && !isDeepStrictEqual(rawReasoningCand, rawFields) ? rawReasoningCand : undefined
            const legacySerializedDigest = fingerprint({
              projectId: input.projectId,
              schemaRevisionId: input.schemaRevisionId,
              strategy: input.strategy,
              sourceRevisionIds: sortedSourceRevs,
              options: validatedOptions,
              targetId: rawFields.id,
              target: rawFields,
              ...(rawDistinctReasoning ? { reasoningTarget: rawDistinctReasoning } : {}),
              startPage,
              catalogConcurrency: effectiveConcurrency,
            })
            if (storedDigest === legacySerializedDigest) return true
            if (rawDistinctReasoning) {
              const earlyReasoningDigest = computeBatchSelectionDigest({
                projectId: input.projectId,
                schemaRevisionId: input.schemaRevisionId,
                strategy: input.strategy,
                sourceRevisionIds: sortedSourceRevs,
                options: validatedOptions,
                targetId: rawFields.id,
                reasoningTargetId: rawDistinctReasoning.id,
                reasoningModel: rawDistinctReasoning.model,
                startPage,
                catalogConcurrency: effectiveConcurrency,
              })
              if (storedDigest === earlyReasoningDigest) return true
            }
          }
          return false
        })()
        if (!digestCompatible) return null
        return batchExtractionOpenResponseSchema.parse({
          batchExtraction: replayed,
          disposition: 'replayed',
        })
      }

      const stmt = legacyV6Digest
        ? this.q.db.prepare(
            `SELECT id, selectionDigest FROM batch_extraction
            WHERE projectId=? AND selectionDigest IN (?, ?)
            ORDER BY createdAt DESC, rowid DESC LIMIT ? OFFSET ?`,
          )
        : this.q.db.prepare(
            `SELECT id, selectionDigest FROM batch_extraction
            WHERE projectId=? AND selectionDigest=?
            ORDER BY createdAt DESC, rowid DESC LIMIT ? OFFSET ?`,
          )
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const candidateRows = legacyV6Digest
          ? stmt.all(input.projectId, selectionDigest, legacyV6Digest, PAGE_SIZE, offset)
          : stmt.all(input.projectId, selectionDigest, PAGE_SIZE, offset)
        if (candidateRows.length === 0) break
        for (const candidate of candidateRows) {
          const matched = verifyCandidate(String(candidate.id), String(candidate.selectionDigest))
          if (matched) return matched
        }
        if (candidateRows.length < PAGE_SIZE) break
      }

      const compatStmt = this.q.db.prepare(
        `SELECT id, selectionDigest FROM batch_extraction
        WHERE projectId=? AND schemaRevisionId=? AND strategy=?
        ORDER BY createdAt DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const candidateRows = compatStmt.all(input.projectId, input.schemaRevisionId, input.strategy, PAGE_SIZE, offset)
        if (candidateRows.length === 0) break
        for (const candidate of candidateRows) {
          const matched = verifyCandidate(String(candidate.id), String(candidate.selectionDigest))
          if (matched) return matched
        }
        if (candidateRows.length < PAGE_SIZE) break
      }
    }

    const batchId = randomUUID()
    const createdAt = new Date().toISOString()
    this.engine.admitBatch(
      {
        batchId,
        projectId: input.projectId,
        schemaRevisionId: input.schemaRevisionId,
        strategy: input.strategy,
        trial,
        selectionDigest,
        createdAt,
        target: input.target,
        ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
        options: validatedOptions,
        startPage,
        catalogConcurrency: effectiveConcurrency,
        schema,
        members: resolvedMembers,
      },
      initialConfig,
      codexAccountFingerprint,
      reasoningConfig,
      claudeAccountFingerprint,
      epochs,
    )

    return batchExtractionOpenResponseSchema.parse({
      batchExtraction: this.readBatch(batchId, input.projectId),
      disposition: 'created',
    })
  }

  estimateBatchExtraction(input: {
    projectId: string
    schemaRevisionId: string
    sourceDocumentIds: readonly string[]
    strategy?: 'ARTICLE' | 'CATALOG'
    target?: Target
  }): BatchExtractionEstimateResponse {
    this.assertProject(input.projectId)
    if (
      input.sourceDocumentIds.length === 0 ||
      input.sourceDocumentIds.length > BATCH_EXTRACTION_SELECTION_LIMIT ||
      new Set(input.sourceDocumentIds).size !== input.sourceDocumentIds.length
    ) {
      throw Error('invalid_batch_selection')
    }
    const schema = this.q.db
      .prepare('SELECT projectId FROM schema_revision WHERE id=?')
      .get(input.schemaRevisionId)
    if (!schema || String(schema.projectId) !== input.projectId) {
      throw Error('unknown_schema')
    }
    const placeholders = input.sourceDocumentIds.map(() => '?').join(',')
    const docs = this.q.db
      .prepare(`SELECT id, pageCount FROM document WHERE projectId=? AND id IN (${placeholders})`)
      .all(input.projectId, ...input.sourceDocumentIds)
    if (docs.length !== input.sourceDocumentIds.length) {
      throw Error('invalid_batch_selection')
    }
    const totalPages = docs.reduce((sum, d) => sum + Math.max(0, Number(d.pageCount ?? 0)), 0)
    // A project estimate never borrows timings from another template revision,
    // strategy or Fields destination. Older checkpoints simply lack a sample.
    if (input.strategy && input.target && docs.every(d => Number(d.pageCount) > 0)) {
      const samples = this.q.db.prepare(`
        SELECT json_extract(c.header,'$.workerMs') AS ms, d.pageCount AS pages
        FROM job j
        JOIN checkpoint c ON c.job=j.id AND c.version=j.version
        JOIN selection s ON s.job=j.id AND s.id=j.selection
        JOIN source_revision r ON r.id=j.source
        JOIN document d ON d.id=r.documentId
        WHERE j.project=? AND j.state='complete' AND j.epoch=1 AND d.pageCount>0
          AND json_extract(s.inputs,'$.schemaRevisionId')=?
          AND json_extract(s.inputs,'$.strategy')=?
          AND json_extract(s.inputs,'$.target.id')=?
          AND json_extract(s.inputs,'$.target.provider')=?
          AND json_extract(s.inputs,'$.target.model')=?
          AND json_extract(s.inputs,'$.target.baseUrl')=?
          AND json_extract(c.header,'$.workerMs')>0
        ORDER BY c.rowid DESC LIMIT 50`)
        .all(input.projectId, input.schemaRevisionId, input.strategy, input.target.id,
          input.target.provider, input.target.model, input.target.baseUrl)
      if (samples.length) {
        const rate = median(samples.map(row => Number(row.ms) / Number(row.pages)))
        const perDocumentMs = Object.fromEntries(docs.map(d => [String(d.id), Math.round(Number(d.pageCount) * rate)]))
        return batchExtractionEstimateResponseSchema.parse({
          available: true, estimatedMs: Object.values(perDocumentMs).reduce((sum, ms) => sum + ms, 0),
          estimatedQueueWaitMs: null, perDocumentMs, calibrationSource: 'project',
          sampleCount: samples.length, documentCount: docs.length, totalPages,
        })
      }
    }
    return batchExtractionEstimateResponseSchema.parse({
      available: false,
      estimatedMs: null,
      estimatedQueueWaitMs: null,
      calibrationSource: 'fallback',
      sampleCount: 0,
      documentCount: docs.length,
      totalPages,
    })
  }

  compareBatchExtractions(input: {
    projectId: string
    baselineBatchId: string
    targetBatchId: string
  }): BatchCompareProjectionsResponse {
    this.assertProject(input.projectId)
    const baseline = this.readBatch(input.baselineBatchId, input.projectId)
    const target = this.readBatch(input.targetBatchId, input.projectId)

    const extractionIds = new Set<string>()
    for (const member of [...baseline.members, ...target.members]) {
      if (canCompareBatchMember(member)) {
        extractionIds.add(member.extractionId)
      }
    }

    const pagesMap = new Map<string, ReturnType<DurableStore['page']>>()
    for (const extractionId of extractionIds) {
      try {
        pagesMap.set(extractionId, this.durable.page(extractionId, {}, { unbounded: true }))
      } catch {
        // Leave unavailable member page absent so diffBatchExtractions marks it unavailable cleanly.
      }
    }

    let baselineSchema: SchemaRevision | null = null
    try {
      baselineSchema = toSchemaRevisionDto(this.definitions.getSchemaRevision(baseline.schemaRevisionId))
    } catch {
      baselineSchema = null
    }
    let targetSchema: SchemaRevision | null = baselineSchema
    if (target.schemaRevisionId !== baseline.schemaRevisionId) {
      try {
        targetSchema = toSchemaRevisionDto(this.definitions.getSchemaRevision(target.schemaRevisionId))
      } catch {
        targetSchema = null
      }
    }

    const docNames = new Map<string, string>()
    for (const row of this.q.db.prepare('SELECT id, name FROM document WHERE projectId=?').all(input.projectId)) {
      docNames.set(String(row.id), displayName(String(row.name)))
    }
    const documentName = (sourceDocumentId: string) => docNames.get(sourceDocumentId) ?? sourceDocumentId

    const inputs = {
      baseline,
      target,
      baselinePages: pagesMap,
      targetPages: pagesMap,
      baselineSchema,
      targetSchema,
      documentName,
    }
    const generatedAt = new Date().toISOString()

    const project = (basis: ComparisonBasisDto) => {
      const comparison = diffBatchExtractions({ ...inputs, basis })
      return {
        baselineBatchId: baseline.batchExtractionId,
        targetBatchId: target.batchExtractionId,
        basis,
        baselineSchema,
        targetSchema,
        columns: comparison.columns.map(column => ({
          fieldId: column.fieldId,
          name: column.name,
          displayName: column.displayName,
          document: column.document,
          schemaChangeKind: column.schemaChange?.kind ?? null,
        })),
        rows: comparison.rows.map(row => {
          const basePage = row.baselineMember ? pagesMap.get(row.baselineMember.extractionId) ?? null : null
          const targetPage = row.targetMember ? pagesMap.get(row.targetMember.extractionId) ?? null : null
          return {
            sourceDocumentId: row.sourceDocumentId,
            name: row.name,
            alignment: row.alignment,
            ...(row.unavailableReason ? { unavailableReason: row.unavailableReason } : {}),
            baselineExtractionId: row.baselineMember?.extractionId ?? null,
            targetExtractionId: row.targetMember?.extractionId ?? null,
            baselineSnapshotVersion: basePage?.snapshotVersion ?? null,
            baselineFeedbackVersion: basePage?.feedbackVersion ?? null,
            targetSnapshotVersion: targetPage?.snapshotVersion ?? null,
            targetFeedbackVersion: targetPage?.feedbackVersion ?? null,
            cells: Object.fromEntries(row.cells.entries()),
            changedCount: row.changedCount,
            missingBaseline: row.missingBaseline,
            missingTarget: row.missingTarget,
            recordsBaseline: row.recordsBaseline,
            recordsTarget: row.recordsTarget,
          }
        }),
        stats: comparison.stats,
        generatedAt,
      }
    }

    return batchCompareProjectionsResponseSchema.parse({
      model: project('model'),
      reviewed: project('reviewed'),
    })
  }

  async exportBatch(input: {
    batchExtractionId: string
    projectId?: string
    format: ExportFormat
    choices?: ExportChoices
    members?: readonly ExportBatchMemberPin[]
    name?: string
  }): Promise<ExportPayload> {
    const batch = this.readBatch(input.batchExtractionId, input.projectId)
    const docNames = new Map<string, string>()
    for (const row of this.q.db.prepare('SELECT id, name FROM document WHERE projectId=?').all(batch.projectContextId)) {
      docNames.set(String(row.id), displayName(String(row.name)))
    }

    const pinMap = input.members ? new Map(input.members.map(m => [m.extractionId, m])) : null
    const selectedMembers = pinMap
      ? batch.members.filter(m => pinMap.has(m.extractionId))
      : batch.members

    const exportMembers: DurableBatchExportMember[] = []
    const snapshots: DurableBatchExportSnapshot[] = []

    for (const member of selectedMembers) {
      const sourceDocumentName = docNames.get(member.sourceDocumentId) ?? member.sourceDocumentId
      const pin = pinMap?.get(member.extractionId)
      const exportMember: DurableBatchExportMember = {
        extractionId: member.extractionId,
        sourceDocumentId: member.sourceDocumentId,
        sourceDocumentName,
        sourceRevisionId: member.sourceRepresentationRevisionId,
        status: member.executionStatus,
        batchExtractionId: batch.batchExtractionId,
        ...(member.currentReview
          ? {
              review: {
                snapshotVersion: member.currentReview.snapshotVersion,
                feedbackVersion: member.currentReview.feedbackVersion,
              },
            }
          : {}),
      }
      exportMembers.push(exportMember)

      const state = this.durable.read(member.extractionId)
      const snapshotVersion = pin?.snapshotVersion ?? state.snapshotVersion
      if (snapshotVersion <= 0) continue
      const page = this.durable.page(
        member.extractionId,
        {
          snapshotVersion,
          ...(pin?.feedbackVersion !== undefined ? { feedbackVersion: pin.feedbackVersion } : {}),
        },
        { unbounded: true },
      )
      const validEmptyCatalog =
        state.strategy === 'CATALOG' &&
        (page.status === 'COMPLETED' || page.finalization !== null || pin !== undefined)
      if (page.values.length === 0 && !validEmptyCatalog) continue

      let selection = state.selection
      const selRow = this.q.selection(member.extractionId, this.q.selectionAt(member.extractionId, snapshotVersion))
      if (selRow) {
        selection = {
          ...state.selection,
          id: selRow.id,
          ordinal: selRow.ordinal,
          schemaRevisionId: selRow.inputs.schemaRevisionId,
          schemaTree: selRow.inputs.schema,
        }
      }
      const fixed: DurableExportFixed = {
        state: {
          extractionId: state.extractionId,
          strategy: state.strategy,
          sourceRevisionId: state.sourceRevisionId,
          selection: {
            ordinal: selection.ordinal,
            schemaTree: isRecord(selection.schemaTree)
              ? (selection.schemaTree as NonNullable<DurableExportFixed['state']['selection']>['schemaTree'])
              : null,
          },
        },
        page: {
          status: page.status,
          snapshotVersion: page.snapshotVersion,
          feedbackVersion: page.feedbackVersion,
          finalization: page.finalization,
          review: page.review,
          reviewCounts: page.reviewCounts,
        },
      }
      snapshots.push({ fixed, values: page.values, member: exportMember })
    }

    const batchName = input.name?.trim() || `${batch.extractionSchemaName}-r${batch.schemaRevisionNumber}`
    return buildDurableBatchExportPayload(
      { batchExtractionId: batch.batchExtractionId, name: batchName },
      exportMembers,
      snapshots,
      input.format,
      input.choices ?? DEFAULT_EXPORT_CHOICES,
    )
  }

  listProjectPins(): { projectIds: string[]; pins: Array<{ projectId: string; pinnedAt: string }> } {
    const rows = this.q.db
      .prepare('SELECT projectId, pinnedAt FROM project_pin ORDER BY pinnedAt DESC, projectId ASC')
      .all()
    const pins = rows.map(r => ({ projectId: String(r.projectId), pinnedAt: String(r.pinnedAt) }))
    return { projectIds: pins.map(p => p.projectId), pins }
  }

  toggleProjectPin(projectId: string, pinned?: boolean): {
    projectId: string
    pinned: boolean
    pinnedAt: string | null
    projectIds: string[]
  } {
    this.assertProject(projectId)
    let nextPinned = false
    let pinnedAt: string | null = null
    this.q.write(() => {
      const existing = this.q.db
        .prepare('SELECT pinnedAt FROM project_pin WHERE projectId=?')
        .get(projectId)
      const wantPinned = pinned !== undefined ? pinned : !existing
      if (wantPinned) {
        if (existing) {
          pinnedAt = String(existing.pinnedAt)
        } else {
          pinnedAt = new Date().toISOString()
          this.q.db.prepare('INSERT INTO project_pin(projectId, pinnedAt) VALUES(?,?)').run(projectId, pinnedAt)
        }
        nextPinned = true
      } else {
        this.q.db.prepare('DELETE FROM project_pin WHERE projectId=?').run(projectId)
        nextPinned = false
        pinnedAt = null
      }
    })
    return {
      projectId,
      pinned: nextPinned,
      pinnedAt,
      projectIds: this.listProjectPins().projectIds,
    }
  }
}
