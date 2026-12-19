import type { DurablePage } from 'extraction/durable-types'
import { isRetiredNativePlaceholder } from 'extraction/value-disagreement'
import {
  fallbackSchemaDefinitionDtoSchema,
  type BatchCompareProjectionResponse,
} from '../../shared/batchCompare.contract'
import type { DurableState } from '../durableExtractionApi'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import { diffSchemaRevisions } from '../../shared/schemaChanges'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import {
  extractBatchErrorCode,
  getDefaultBatchApi,
  type BatchApi,
} from '../batchApi'
import {
  canCompareBatchMember,
  collectBatchReferencedRevisions,
  diffBatchExtractions,
  splitPagesByBatchSide,
} from '../batchComparison'
import { cacheImmutableCut, getCachedImmutableCut } from '../comparePageCache'
import { getDefaultDurableApi, type DurableApi } from '../durableApi'
import {
  buildCoexistenceChecker,
  buildTransitiveFieldGraph,
  type RevisionPairDiff,
  type SchemaDefinitionLike,
} from '../extractionResultDiff'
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
  durableApi?: Pick<DurableApi, 'getSchemaRevision' | 'readHead' | 'readValues'> &
    Partial<Pick<DurableApi, 'readHistorySummary'>>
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
  const revisionsById = new Map<string, SchemaRevision>()
  if (projection.revisions) {
    for (const [id, rev] of Object.entries(projection.revisions)) revisionsById.set(id, rev)
  }
  if (projection.baselineSchema) revisionsById.set(projection.baselineSchema.schemaRevisionId, projection.baselineSchema)
  if (projection.targetSchema) revisionsById.set(projection.targetSchema.schemaRevisionId, projection.targetSchema)

  const fallbackDefinitionsByRevisionId = new Map<string, SchemaDefinitionLike>()
  if (projection.fallbackDefinitions) {
    for (const [id, def] of Object.entries(projection.fallbackDefinitions)) {
      fallbackDefinitionsByRevisionId.set(id, def)
    }
  }

  const allHydratedDefs = new Map<string, SchemaDefinitionLike>()
  for (const [id, rev] of revisionsById) allHydratedDefs.set(id, rev)
  for (const [id, def] of fallbackDefinitionsByRevisionId) {
    if (!allHydratedDefs.has(id)) allHydratedDefs.set(id, def)
  }
  const baseHydrateCoexist = buildCoexistenceChecker({ defsById: allHydratedDefs })
  const observedCoexistenceSets = (projection.observedCoexistenceGroups ?? []).map((group) => new Set(group))
  const hydrateCoexist =
    observedCoexistenceSets.length > 0
      ? (idA: string, idB: string): boolean => {
          if (!idA || !idB || idA === idB) return false
          if (baseHydrateCoexist(idA, idB)) return true
          return observedCoexistenceSets.some((set) => set.has(idA) && set.has(idB))
        }
      : baseHydrateCoexist

  // R30-3: Build a nested transitive graph over all hydrated definitions so reconstructed
  // `schemaDiff` and `revisionPairDiffs` match server-side nested rename alignment identically.
  const directHydrateDiffCache = new Map<string, ReadonlyMap<string, string>>()
  const hydrateGraph = buildTransitiveFieldGraph({
    defsById: allHydratedDefs,
    extraCoexistAsDistinctFields: hydrateCoexist,
    directBeforeToAfter: (aId, bId) => {
      const key = `${aId}::${bId}`
      const cached = directHydrateDiffCache.get(key)
      if (cached) return cached
      const aDef = allHydratedDefs.get(aId)
      const bDef = allHydratedDefs.get(bId)
      if (!aDef || !bDef) return null
      const map = diffSchemaRevisions(aDef, bDef, { coexistAsDistinctFields: hydrateCoexist }).beforeIdToAfterId
      directHydrateDiffCache.set(key, map)
      return map
    },
    normalizeScope: baseline.strategy === 'ARTICLE' && target.strategy === 'ARTICLE',
  })

  const diffHydratedPair = (
    bId: string,
    tId: string,
    bDef: SchemaDefinitionLike,
    tDef: SchemaDefinitionLike,
  ) => {
    const nestedExtra = hydrateGraph.mapNestedOnlyBetween(bId, tId)
    return diffSchemaRevisions(bDef, tDef, {
      coexistAsDistinctFields: hydrateCoexist,
      ...(nestedExtra && nestedExtra.size > 0 ? { extraBeforeToAfter: nestedExtra } : {}),
    })
  }

  const schemaDiff = projection.baselineSchema && projection.targetSchema
    ? diffHydratedPair(
        projection.baselineSchema.schemaRevisionId,
        projection.targetSchema.schemaRevisionId,
        projection.baselineSchema,
        projection.targetSchema,
      )
    : null
  const baselineByDoc = new Map(baseline.members.map((member) => [member.sourceDocumentId, member]))
  const targetByDoc = new Map(target.members.map((member) => [member.sourceDocumentId, member]))

  const columns = projection.columns.map((column) => ({
    ...column,
    key: column.key ?? column.fieldId,
    schemaChange:
      schemaDiff?.changesById.get(column.fieldId) ??
      (column.baselineFieldId ? schemaDiff?.changesById.get(column.baselineFieldId) : undefined) ??
      (column.schemaChangeKind
        ? {
            id: column.fieldId,
            kind: column.schemaChangeKind,
            before: null,
            after: null,
            parentId: null,
            outcome: 'applied' as const,
            details: [],
            beforePath: null,
            afterPath: null,
          }
        : null),
  }))

  const pairDiffsByKey = new Map<string, RevisionPairDiff>()
  const addRevisionPair = (bId: string | null | undefined, tId: string | null | undefined) => {
    if (!bId || !tId) return
    const key = `${bId}::${tId}`
    if (pairDiffsByKey.has(key)) return
    const bDef = revisionsById.get(bId) ?? fallbackDefinitionsByRevisionId.get(bId)
    const tDef = revisionsById.get(tId) ?? fallbackDefinitionsByRevisionId.get(tId)
    if (bDef && tDef) {
      pairDiffsByKey.set(key, {
        baselineRevisionId: bId,
        targetRevisionId: tId,
        diff: diffHydratedPair(bId, tId, bDef, tDef),
      })
    }
  }
  // Treat the server's top-level revisionPairs list as authoritative when provided.
  const useCellPairsFallback = projection.revisionPairs === undefined
  let hasCellRevisionPairs = false
  if (projection.revisionPairs !== undefined) {
    for (const pairRef of projection.revisionPairs) {
      addRevisionPair(pairRef.baselineRevisionId, pairRef.targetRevisionId)
    }
  }
  const rows = projection.rows.map((row) => {
    for (const cell of Object.values(row.cells)) {
      if (cell.revisionPairs !== undefined) {
        hasCellRevisionPairs = true
        if (useCellPairsFallback) {
          for (const pairRef of cell.revisionPairs) {
            addRevisionPair(pairRef.baselineRevisionId, pairRef.targetRevisionId)
          }
        }
      }
    }
    return {
      sourceDocumentId: row.sourceDocumentId,
      name: documentName(row.sourceDocumentId) || row.name,
      alignment: row.alignment,
      ...(row.unavailableReason ? { unavailableReason: row.unavailableReason } : {}),
      baselineMember: baselineByDoc.get(row.sourceDocumentId) ?? null,
      targetMember: targetByDoc.get(row.sourceDocumentId) ?? null,
      baselineSnapshotVersion: row.baselineSnapshotVersion,
      baselineFeedbackVersion: row.baselineFeedbackVersion,
      targetSnapshotVersion: row.targetSnapshotVersion,
      targetFeedbackVersion: row.targetFeedbackVersion,
      // R21-3: Preserve omitted per-document provenance and relation totals on legacy pre-PR2 projections
      // so exports derive legacy unavailable counts accurately instead of defaulting them to 0.
      ...(row.baselineProducingRevisionIds !== undefined
        ? { baselineProducingRevisionIds: row.baselineProducingRevisionIds }
        : {}),
      ...(row.targetProducingRevisionIds !== undefined
        ? { targetProducingRevisionIds: row.targetProducingRevisionIds }
        : {}),
      ...(row.unresolvedRevisionIds !== undefined
        ? { unresolvedRevisionIds: row.unresolvedRevisionIds }
        : {}),
      ...(row.definitionOnlyDiffCount !== undefined
        ? { definitionOnlyDiffCount: row.definitionOnlyDiffCount }
        : {}),
      ...(row.unknownRelationCount !== undefined
        ? { unknownRelationCount: row.unknownRelationCount }
        : {}),
      diff: null,
      cells: new Map(Object.entries(row.cells)),
      changedCount: row.changedCount,
      missingBaseline: row.missingBaseline,
      missingTarget: row.missingTarget,
      recordsBaseline: row.recordsBaseline,
      recordsTarget: row.recordsTarget,
    }
  })

  const hasAuthoritativeProvenance = projection.revisionPairs !== undefined || hasCellRevisionPairs

  return {
    schemaDiff,
    revisionsById,
    ...(fallbackDefinitionsByRevisionId.size > 0 ? { fallbackDefinitionsByRevisionId } : {}),
    // R5-5 + R20-6: Preserve `undefined` for legacy pre-PR2 servers omitting provenance so UI/exports
    // distinguish unavailable metadata from explicitly empty revision lists.
    ...(hasAuthoritativeProvenance ? { revisionPairDiffs: [...pairDiffsByKey.values()] } : {}),
    ...(projection.producingRevisions ? { producingRevisions: projection.producingRevisions } : {}),
    ...(projection.unresolvedRevisionIds !== undefined
      ? { unresolvedRevisionIds: projection.unresolvedRevisionIds }
      : {}),
    columns,
    rows,
    stats: projection.stats,
  }
}

async function fetchRevisionByFamily(
  projectContextId: string,
  extractionSchemaId: string,
  schemaRevisionId: string,
  signal: AbortSignal,
  durableApi: Pick<DurableApi, 'getSchemaRevision'>,
): Promise<SchemaRevision | null> {
  const saved = getCachedSchemaRevision(projectContextId, extractionSchemaId, schemaRevisionId)
  if (saved) return saved
  const loaded = await durableApi
    .getSchemaRevision(projectContextId, extractionSchemaId, schemaRevisionId, signal)
    .catch(() => null)
  if (loaded && !signal.aborted) cacheSchemaRevision(projectContextId, loaded)
  return loaded
}

async function legacyComparison(
  pair: BatchComparePair,
  signal: AbortSignal,
  durableApi: Pick<DurableApi, 'getSchemaRevision' | 'readHead' | 'readValues'> &
    Partial<Pick<DurableApi, 'readHistorySummary'>>,
): Promise<BatchComparison> {
  const { projectContextId, baseline, target, documentName } = pair
  const baselineByDoc = new Map(baseline.members.map((member) => [member.sourceDocumentId, member]))
  const ids = new Set<string>()
  for (const later of target.members) {
    const earlier = baselineByDoc.get(later.sourceDocumentId)
    if (
      !earlier ||
      !canCompareBatchMember(earlier, baseline.strategy) ||
      !canCompareBatchMember(later, target.strategy)
    ) {
      continue
    }
    ids.add(earlier.extractionId)
    ids.add(later.extractionId)
  }
  const queue = [...ids].values()
  const pages = new Map<string, DurablePage>()
  const headsById = new Map<string, DurableState>()
  const errors = new Map<string, string>()

  await Promise.all(
    Array.from({ length: Math.min(8, ids.size) }, async () => {
      for (const id of queue) {
        signal.throwIfAborted()
        try {
          const head = await durableApi.readHead(id, signal)
          headsById.set(id, head)
          if (head.status === 'FAILED') throw new Error('The extraction failed.')
          const isCompletedCatalog =
            head.strategy === 'CATALOG' && head.status === 'COMPLETED'
          if (!head.snapshotVersion && !isCompletedCatalog) continue
          const { snapshotVersion, feedbackVersion } = head
          const page =
            (snapshotVersion > 0 ? getCachedImmutableCut(id, snapshotVersion, feedbackVersion) : null) ??
            (await durableApi.readValues(id, { snapshotVersion, feedbackVersion }, signal))
          signal.throwIfAborted()
          if (snapshotVersion > 0) cacheImmutableCut(page)
          pages.set(id, page)
        } catch (cause) {
          signal.throwIfAborted()
          errors.set(id, cause instanceof Error ? cause.message : 'The saved results could not be read.')
        }
      }
    }),
  )
  signal.throwIfAborted()

  // R5-7: Recover validated fallback schema trees from matching durable head selections (for empty Catalog cuts
  // and values whose persisted SchemaRevision lookup fails in the legacy comparison path).
  const fallbackSchemaTreesBySelectionId = new Map<string, SchemaDefinitionLike>()
  for (const [id, page] of pages) {
    const head = headsById.get(id)
    const rawSelection = (head as { selection?: unknown } | undefined)?.selection
    if (!rawSelection || typeof rawSelection !== 'object') continue
    const sel = rawSelection as { id?: unknown; schemaRevisionId?: unknown; schemaTree?: unknown }
    if (typeof sel.id !== 'string' || !sel.id || typeof sel.schemaRevisionId !== 'string' || !sel.schemaRevisionId) continue
    const rawTree = sel.schemaTree
    if (!rawTree || typeof rawTree !== 'object' || Array.isArray(rawTree)) continue
    const treeObj = rawTree as Record<string, unknown>
    const parsedTree = fallbackSchemaDefinitionDtoSchema.safeParse({
      recordDescription: treeObj.recordDescription,
      ...(treeObj.recordScope !== undefined ? { recordScope: treeObj.recordScope } : {}),
      schemaNodes: treeObj.schemaNodes,
    })
    if (!parsedTree.success) continue

    const matchesPageContext =
      page.schemaRevisionId === sel.schemaRevisionId &&
      (page.selectionId ? page.selectionId === sel.id : head?.snapshotVersion === page.snapshotVersion)
    const matchesAnyValue = page.values.some(
      (v) => v.selectionId === sel.id && v.schemaRevisionId === sel.schemaRevisionId,
    )
    if (matchesPageContext || matchesAnyValue) {
      fallbackSchemaTreesBySelectionId.set(sel.id, parsedTree.data)
      if (matchesPageContext && !page.selectionId) {
        pages.set(id, { ...page, selectionId: sel.id })
      }
    }
  }

  // Map every referenced revision ID to its true extractionSchemaId from page.schemaRevisions (falling back to batch pins).
  const schemaFamilyByRevision = new Map<string, string>()
  schemaFamilyByRevision.set(baseline.schemaRevisionId, baseline.extractionSchemaId)
  schemaFamilyByRevision.set(target.schemaRevisionId, target.extractionSchemaId)
  for (const page of pages.values()) {
    for (const meta of page.schemaRevisions ?? []) {
      if (meta.schemaRevisionId && meta.extractionSchemaId) {
        schemaFamilyByRevision.set(meta.schemaRevisionId, meta.extractionSchemaId)
      }
    }
  }

  const { revisionIds } = collectBatchReferencedRevisions({
    baseline,
    target,
    pagesMap: pages,
  })

  const revisionsById = new Map<string, SchemaRevision>()
  await Promise.all(
    revisionIds.map(async (revId) => {
      const familyId =
        schemaFamilyByRevision.get(revId) ??
        (revId === target.schemaRevisionId ? target.extractionSchemaId : baseline.extractionSchemaId)
      const rev = await fetchRevisionByFamily(projectContextId, familyId, revId, signal, durableApi)
      if (rev) revisionsById.set(rev.schemaRevisionId, rev)
    }),
  )
  signal.throwIfAborted()

  // R28-7: When any producing or context Schema Revision is unavailable from the revision store and
  // not already covered by `head.selection`, recover validated historical `selection.schemaTree`
  // definitions from the affected extractions' History summaries (matching Document Compare).
  if (durableApi.readHistorySummary) {
    const extIdsNeedingHistory: string[] = []
    for (const [extId, page] of pages) {
      const missingContext =
        Boolean(page.schemaRevisionId) &&
        !revisionsById.has(page.schemaRevisionId) &&
        !(page.selectionId && fallbackSchemaTreesBySelectionId.has(page.selectionId))
      const missingValueRev = page.values.some(
        (v) =>
          !isRetiredNativePlaceholder(v) &&
          Boolean(v.schemaRevisionId) &&
          !revisionsById.has(v.schemaRevisionId) &&
          (!v.selectionId || !fallbackSchemaTreesBySelectionId.has(v.selectionId)),
      )
      if (missingContext || missingValueRev) extIdsNeedingHistory.push(extId)
    }
    if (extIdsNeedingHistory.length > 0) {
      const historyQueue = extIdsNeedingHistory.values()
      const readHistorySummary = durableApi.readHistorySummary
      await Promise.all(
        Array.from({ length: Math.min(8, extIdsNeedingHistory.length) }, async () => {
          for (const extId of historyQueue) {
            signal.throwIfAborted()
            const summary = await readHistorySummary(extId, signal).catch(() => null)
            signal.throwIfAborted()
            const page = pages.get(extId)
            if (!page || !summary?.selections?.length) continue
            const matchingContextSelections: string[] = []
            for (const rawSel of summary.selections) {
              const sel = rawSel as { id?: unknown; schemaRevisionId?: unknown; schemaTree?: unknown }
              if (
                typeof sel.id !== 'string' ||
                !sel.id ||
                typeof sel.schemaRevisionId !== 'string' ||
                !sel.schemaRevisionId
              ) {
                continue
              }
              if (revisionsById.has(sel.schemaRevisionId)) continue
              const rawTree = sel.schemaTree
              if (!rawTree || typeof rawTree !== 'object' || Array.isArray(rawTree)) continue
              const treeObj = rawTree as Record<string, unknown>
              const parsedTree = fallbackSchemaDefinitionDtoSchema.safeParse({
                recordDescription: treeObj.recordDescription,
                ...(treeObj.recordScope !== undefined ? { recordScope: treeObj.recordScope } : {}),
                schemaNodes: treeObj.schemaNodes,
              })
              if (!parsedTree.success) continue
              const matchesAnyValue = page.values.some(
                (v) => v.selectionId === sel.id && v.schemaRevisionId === sel.schemaRevisionId,
              )
              const matchesPageContext =
                page.schemaRevisionId === sel.schemaRevisionId &&
                (!page.selectionId || page.selectionId === sel.id)
              if (matchesAnyValue || matchesPageContext) {
                fallbackSchemaTreesBySelectionId.set(sel.id, parsedTree.data)
              }
              if (matchesPageContext) matchingContextSelections.push(sel.id)
            }
            if (!page.selectionId && matchingContextSelections.length > 0) {
              pages.set(extId, {
                ...page,
                selectionId: matchingContextSelections[matchingContextSelections.length - 1]!,
              })
            }
          }
        }),
      )
      signal.throwIfAborted()
    }
  }

  const baselineSchema = revisionsById.get(baseline.schemaRevisionId) ?? null
  const targetSchema = revisionsById.get(target.schemaRevisionId) ?? null
  const { baselinePages, targetPages } = splitPagesByBatchSide(baseline, target, pages)

  const project = (basis: 'model' | 'reviewed'): BatchCompareResult => {
    const result = diffBatchExtractions({
      baseline,
      target,
      baselinePages,
      targetPages,
      baselineSchema,
      targetSchema,
      revisionsById,
      fallbackSchemaTreesBySelectionId:
        fallbackSchemaTreesBySelectionId.size > 0 ? fallbackSchemaTreesBySelectionId : null,
      basis,
      documentName,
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
