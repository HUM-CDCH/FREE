import type { DurablePage } from 'extraction/durable-types'
import type { BatchCompareProjectionResponse } from '../../shared/batchCompare.contract'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import { diffSchemaRevisions } from '../../shared/schemaChanges'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import {
  extractBatchErrorCode,
  getDefaultBatchApi,
  type BatchApi,
} from '../batchApi'
import { canCompareBatchMember, diffBatchExtractions } from '../batchComparison'
import { cacheImmutableCut, getCachedImmutableCut } from '../comparePageCache'
import { getDefaultDurableApi, type DurableApi } from '../durableApi'
import { cacheSchemaRevision, getCachedSchemaRevision } from '../useSchemaRevisionDiff'
import { BatchRequestError } from './batchExtractions'
import type { BatchComparison } from './BatchCompareCoordinator'
import type { BatchCompareResult } from './batchCompareRows'

export type BatchComparePair = {
  projectContextId: string
  baseline: BatchExtraction
  target: BatchExtraction
  documentName: (id: string) => string
}

export type LoadBatchComparisonDeps = {
  batchApi?: Pick<BatchApi, 'compareBatchExtractions' | 'capabilities'>
  durableApi?: Pick<DurableApi, 'getSchemaRevision' | 'readHead' | 'readValues'>
}

const PROJECTION_UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
  'unsupported_operation',
  'not_implemented',
  'batch_compare_projection_unsupported',
])

function isProjectionUnsupportedError(error: unknown): boolean {
  const code = extractBatchErrorCode(error)
  if (code !== null && PROJECTION_UNSUPPORTED_CODES.has(code)) return true
  return (
    error instanceof BatchRequestError &&
    (error.status === 405 || (error.status === 404 && error.message === 'API route not found.'))
  )
}

function hydrate(projection: BatchCompareProjectionResponse, pair: BatchComparePair): BatchCompareResult {
  const { baseline, target, documentName } = pair
  const schemaDiff = projection.baselineSchema && projection.targetSchema
    ? diffSchemaRevisions(projection.baselineSchema, projection.targetSchema)
    : null
  const baselineByDoc = new Map(baseline.members.map((member) => [member.sourceDocumentId, member]))
  const targetByDoc = new Map(target.members.map((member) => [member.sourceDocumentId, member]))
  const columns = projection.columns.map((column) => ({
    ...column,
    schemaChange: schemaDiff?.changesById.get(column.fieldId) ??
      (column.schemaChangeKind ? {
        id: column.fieldId,
        kind: column.schemaChangeKind,
        before: null,
        after: null,
        parentId: null,
        outcome: 'applied' as const,
        details: [],
        beforePath: null,
        afterPath: null,
      } : null),
  }))
  const rows = projection.rows.map((row) => ({
    sourceDocumentId: row.sourceDocumentId,
    name: documentName(row.sourceDocumentId) || row.name,
    alignment: row.alignment,
    ...(row.unavailableReason ? { unavailableReason: row.unavailableReason } : {}),
    baselineMember: baselineByDoc.get(row.sourceDocumentId) ?? null,
    targetMember: targetByDoc.get(row.sourceDocumentId) ?? null,
    diff: null,
    cells: new Map(Object.entries(row.cells)),
    changedCount: row.changedCount,
    missingBaseline: row.missingBaseline,
    missingTarget: row.missingTarget,
    recordsBaseline: row.recordsBaseline,
    recordsTarget: row.recordsTarget,
  }))
  return { schemaDiff, columns, rows, stats: projection.stats }
}

async function revision(
  pair: BatchComparePair,
  batch: BatchExtraction,
  signal: AbortSignal,
  durableApi: Pick<DurableApi, 'getSchemaRevision'>,
): Promise<SchemaRevision | null> {
  const { projectContextId } = pair
  const saved = getCachedSchemaRevision(projectContextId, batch.extractionSchemaId, batch.schemaRevisionId)
  if (saved) return saved
  const loaded = await durableApi
    .getSchemaRevision(projectContextId, batch.extractionSchemaId, batch.schemaRevisionId, signal)
    .catch(() => null)
  if (loaded && !signal.aborted) cacheSchemaRevision(projectContextId, loaded)
  return loaded
}

async function legacyComparison(
  pair: BatchComparePair,
  signal: AbortSignal,
  durableApi: Pick<DurableApi, 'getSchemaRevision' | 'readHead' | 'readValues'>,
): Promise<BatchComparison> {
  const { baseline, target, documentName } = pair
  const baselineByDoc = new Map(baseline.members.map((member) => [member.sourceDocumentId, member]))
  const ids = new Set<string>()
  for (const later of target.members) {
    const earlier = baselineByDoc.get(later.sourceDocumentId)
    if (!earlier || !canCompareBatchMember(earlier) || !canCompareBatchMember(later)) continue
    ids.add(earlier.extractionId)
    ids.add(later.extractionId)
  }
  const queue = [...ids].values()
  const pages = new Map<string, DurablePage>()
  const errors = new Map<string, string>()
  const earlierRevision = revision(pair, baseline, signal, durableApi)
  const laterRevision = target.schemaRevisionId === baseline.schemaRevisionId
    ? earlierRevision
    : revision(pair, target, signal, durableApi)
  const [baselineSchema, targetSchema] = await Promise.all([
    earlierRevision,
    laterRevision,
    Promise.all(Array.from({ length: Math.min(8, ids.size) }, async () => {
      for (const id of queue) {
        signal.throwIfAborted()
        try {
          const head = await durableApi.readHead(id, signal)
          if (head.status === 'FAILED') throw new Error('The extraction failed.')
          if (!head.snapshotVersion) continue
          const { snapshotVersion, feedbackVersion } = head
          const page = getCachedImmutableCut(id, snapshotVersion, feedbackVersion) ??
            await durableApi.readValues(id, { snapshotVersion, feedbackVersion }, signal)
          signal.throwIfAborted()
          cacheImmutableCut(page)
          pages.set(id, page)
        } catch (cause) {
          signal.throwIfAborted()
          errors.set(id, cause instanceof Error ? cause.message : 'The saved results could not be read.')
        }
      }
    })),
  ])
  signal.throwIfAborted()

  const project = (basis: 'model' | 'reviewed'): BatchCompareResult => {
    const result = diffBatchExtractions({
      baseline, target, baselinePages: pages, targetPages: pages,
      baselineSchema, targetSchema, basis, documentName,
    })
    const rows = result.rows.map((row) => {
      if (!row.baselineMember || !row.targetMember) return row
      const loadError = errors.get(row.baselineMember.extractionId) ?? errors.get(row.targetMember.extractionId)
      return loadError ? { ...row, loadError } : row
    })
    return { ...result, rows }
  }
  return { model: project('model'), reviewed: project('reviewed') }
}

export async function loadBatchComparison(
  pair: BatchComparePair,
  signal: AbortSignal,
  deps?: LoadBatchComparisonDeps,
): Promise<BatchComparison> {
  const batchApi = deps?.batchApi ?? getDefaultBatchApi()
  const resolveDurableApi = () => deps?.durableApi ?? getDefaultDurableApi()
  if (batchApi.capabilities?.batchCompareProjection === false) {
    return legacyComparison(pair, signal, resolveDurableApi())
  }
  const { projectContextId, baseline, target } = pair
  try {
    const result = await batchApi.compareBatchExtractions({
      projectContextId,
      baselineBatchId: baseline.batchExtractionId,
      targetBatchId: target.batchExtractionId,
    }, signal)
    return { model: hydrate(result.model, pair), reviewed: hydrate(result.reviewed, pair) }
  } catch (error) {
    signal.throwIfAborted()
    if (!isProjectionUnsupportedError(error)) throw error
  }
  return legacyComparison(pair, signal, resolveDurableApi())
}
