import type { DurablePage } from 'extraction/durable-types'
import { isRetiredNativePlaceholder } from 'extraction/value-disagreement'
import type { BatchExtraction, BatchExtractionMember } from './batchExtraction.contract.js'
import { diffSchemaRevisions, type SchemaRevisionDiff, type SchemaRevisionFieldChange } from './schemaChanges.js'
import type { SchemaRevision } from './schemaRevision.contract.js'
import {
  buildCoexistenceChecker,
  buildTransitiveFieldGraph,
  diffExtractionResults,
  isProducingValue,
  isRowRelationUnavailable,
  producingRevisionIdsForPage,
  type ComparedCompositeEntry,
  type ComparedFieldRow,
  type ComparisonBasis,
  type ExtractionResultDiff,
  type FieldDescriptor,
  type RevisionPairDiff,
  type SchemaDefinitionLike,
  type SchemaRelation,
  type ValueDiffStatus,
} from './extractionResultDiff.js'
import { fieldWords } from './compareValueHelpers.js'

export type AggregatedSchemaRelation = SchemaRelation | 'mixed'

export type BatchCompareRevisionPair = {
  baselineRevisionId: string | null
  targetRevisionId: string | null
  baselineFieldIds?: readonly string[]
  targetFieldIds?: readonly string[]
  hasBaselineProducer?: boolean
  hasTargetProducer?: boolean
  bridgedMissingValue?: boolean
}

export type BatchCompareColumn = {
  key?: string
  fieldId: string
  baselineFieldId?: string | null
  name: string
  displayName: string
  document: boolean
  schemaChange: SchemaRevisionFieldChange | null
}

export type BatchCompareCell = {
  fieldId: string
  status: ValueDiffStatus
  baselineSummary: string
  targetSummary: string
  changedRecords: number
  unreadableRecords?: number
  totalRecords: number
  compositeEntries: readonly ComparedCompositeEntry[] | null
  baselineFieldIds?: readonly string[]
  targetFieldIds?: readonly string[]
  baselineFieldNames?: readonly string[]
  targetFieldNames?: readonly string[]
  baselineRevisionIds?: readonly string[]
  targetRevisionIds?: readonly string[]
  revisionPairs?: readonly BatchCompareRevisionPair[]
  templateRelation?: AggregatedSchemaRelation | null
  fieldRelation?: AggregatedSchemaRelation | null
  hasUnknownRelation?: boolean
  unresolvedMetadata?: boolean
  pairedRecords?: number
  unilateralRecords?: number
}

export type BatchCompareDocumentRow = {
  sourceDocumentId: string
  name: string
  alignment: 'shared' | 'unavailable' | 'only-in-baseline' | 'only-in-target'
  unavailableReason?: string
  baselineMember: BatchExtractionMember | null
  targetMember: BatchExtractionMember | null
  baselineSnapshotVersion?: number | null
  baselineFeedbackVersion?: number | null
  targetSnapshotVersion?: number | null
  targetFeedbackVersion?: number | null
  baselineProducingRevisionIds?: readonly string[]
  targetProducingRevisionIds?: readonly string[]
  unresolvedRevisionIds?: readonly string[]
  definitionOnlyDiffCount?: number
  unknownRelationCount?: number
  diff: ExtractionResultDiff | null
  cells: ReadonlyMap<string, BatchCompareCell>
  changedCount: number
  missingBaseline: number
  missingTarget: number
  recordsBaseline: number
  recordsTarget: number
}

export type BatchCompareStats = {
  sharedDocs: number
  unavailableDocs: number
  onlyBaselineDocs: number
  onlyTargetDocs: number
  changedDocs: number
  changedValues: number
  missingBaseline: number
  missingTarget: number
  recordsBaseline: number
  recordsTarget: number
  definitionOnlyDocs?: number
  unknownRelationCells?: number
}

export type BatchComparisonResult = {
  schemaDiff: SchemaRevisionDiff | null
  revisionsById?: ReadonlyMap<string, SchemaRevision>
  fallbackDefinitionsByRevisionId?: ReadonlyMap<string, SchemaDefinitionLike>
  observedCoexistenceGroups?: readonly (readonly string[])[]
  revisionPairDiffs?: readonly RevisionPairDiff[]
  producingRevisions?: {
    baseline: readonly string[]
    target: readonly string[]
  }
  unresolvedRevisionIds?: readonly string[]
  columns: BatchCompareColumn[]
  rows: BatchCompareDocumentRow[]
  stats: BatchCompareStats
}

/** Returns the column's unique cell map key (`column.key ?? column.fieldId`). */
export function batchColumnKey(column: Pick<BatchCompareColumn, 'key' | 'fieldId'>): string {
  return column.key ?? column.fieldId
}

/** Compare uses available result cuts, including completed empty Catalog runs and completed absent-only cuts. Failed runs remain reviewable outside Compare. */
export function canCompareBatchMember(
  member: Pick<BatchExtractionMember, 'reviewable' | 'executionStatus'> &
    Partial<Pick<BatchExtractionMember, 'completed' | 'missingCount'>>,
  strategy?: 'ARTICLE' | 'CATALOG',
): boolean {
  if (member.executionStatus === 'FAILED') return false
  if (member.reviewable) return true
  if (member.executionStatus === 'COMPLETED' && member.completed) {
    if (strategy === 'CATALOG') return true
    if ((member.missingCount ?? 0) > 0) return true
  }
  return false
}

/** Splits a shared bulk-read pages map into strictly isolated baseline and target views without duplicating reads. */
export function splitPagesByBatchSide(
  baseline: Pick<BatchExtraction, 'members'>,
  target: Pick<BatchExtraction, 'members'>,
  pagesMap: ReadonlyMap<string, DurablePage>,
): {
  baselinePages: Map<string, DurablePage>
  targetPages: Map<string, DurablePage>
} {
  const baselinePages = new Map<string, DurablePage>()
  for (const member of baseline.members) {
    const page = pagesMap.get(member.extractionId)
    if (page) baselinePages.set(member.extractionId, page)
  }
  const targetPages = new Map<string, DurablePage>()
  for (const member of target.members) {
    const page = pagesMap.get(member.extractionId)
    if (page) targetPages.set(member.extractionId, page)
  }
  return { baselinePages, targetPages }
}

/** Collects all distinct schema revision IDs (producing values + snapshot context + batch admission pins) and producing selection IDs. */
export function collectBatchReferencedRevisions(options: {
  baseline: Pick<BatchExtraction, 'schemaRevisionId' | 'members'>
  target: Pick<BatchExtraction, 'schemaRevisionId' | 'members'>
  pagesMap: ReadonlyMap<string, DurablePage>
}): {
  revisionIds: string[]
  selectionIdsByRevisionId: Map<string, Set<string>>
} {
  const revisionIds = new Set<string>()
  if (options.baseline.schemaRevisionId) revisionIds.add(options.baseline.schemaRevisionId)
  if (options.target.schemaRevisionId) revisionIds.add(options.target.schemaRevisionId)
  const selectionIdsByRevisionId = new Map<string, Set<string>>()

  const allowedIds = new Set<string>([
    ...options.baseline.members.map((m) => m.extractionId),
    ...options.target.members.map((m) => m.extractionId),
  ])
  for (const id of allowedIds) {
    const page = options.pagesMap.get(id)
    if (!page) continue
    if (page.schemaRevisionId) {
      revisionIds.add(page.schemaRevisionId)
      if (page.selectionId) {
        let sels = selectionIdsByRevisionId.get(page.schemaRevisionId)
        if (!sels) {
          sels = new Set()
          selectionIdsByRevisionId.set(page.schemaRevisionId, sels)
        }
        sels.add(page.selectionId)
      }
    }
    for (const value of page.values) {
      // R30-2: Include non-retired placeholder revisions/selections for alignment fetches while
      // leaving `producingRevisionIdsForPage` strictly producing-only.
      if (isRetiredNativePlaceholder(value)) continue
      if (value.schemaRevisionId) {
        revisionIds.add(value.schemaRevisionId)
        let sels = selectionIdsByRevisionId.get(value.schemaRevisionId)
        if (!sels) {
          sels = new Set()
          selectionIdsByRevisionId.set(value.schemaRevisionId, sels)
        }
        if (value.selectionId) sels.add(value.selectionId)
      }
    }
  }
  return { revisionIds: [...revisionIds], selectionIdsByRevisionId }
}

export function defaultBatchComparePair(
  batches: readonly BatchExtraction[],
  preferredTargetId?: string | null,
): { baseline: BatchExtraction | null; target: BatchExtraction | null } {
  const newestFirst = [...batches].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.batchExtractionId.localeCompare(a.batchExtractionId),
  )
  const eligible = newestFirst.filter(
    (batch) =>
      batch.executionStatus !== 'FAILED' &&
      batch.members.some((member) => canCompareBatchMember(member, batch.strategy)),
  )
  const candidates = eligible.length > 0 ? eligible : newestFirst
  const comparableDocsFor = (batch: BatchExtraction) =>
    new Set(
      batch.members
        .filter((member) => canCompareBatchMember(member, batch.strategy))
        .map((member) => member.sourceDocumentId),
    )
  const findCompatibleBaseline = (targetBatch: BatchExtraction): BatchExtraction | null => {
    const targetDocs = comparableDocsFor(targetBatch)
    return (
      eligible.find(
        (batch) =>
          batch.batchExtractionId !== targetBatch.batchExtractionId &&
          batch.strategy === targetBatch.strategy &&
          batch.members.some(
            (member) =>
              canCompareBatchMember(member, batch.strategy) &&
              targetDocs.has(member.sourceDocumentId),
          ),
      ) ?? null
    )
  }
  const findSameStrategyBaseline = (targetBatch: BatchExtraction): BatchExtraction | null =>
    eligible.find(
      (batch) =>
        batch.batchExtractionId !== targetBatch.batchExtractionId &&
        batch.strategy === targetBatch.strategy,
    ) ?? null

  // R10-8 + R11-3: Resolve whether the preferred target is actually eligible first. When no eligible
  // preference exists (no preferredTargetId OR preferredTargetId is ineligible such as a running batch
  // without saved results), select the newest eligible target that has a compatible distinct baseline.
  const preferredEligibleTarget = preferredTargetId
    ? eligible.find((batch) => batch.batchExtractionId === preferredTargetId) ?? null
    : null
  if (!preferredEligibleTarget) {
    for (const candidateTarget of eligible) {
      const compatible = findCompatibleBaseline(candidateTarget)
      if (compatible) return { baseline: compatible, target: candidateTarget }
    }
    for (const candidateTarget of eligible) {
      const sameStrat = findSameStrategyBaseline(candidateTarget)
      if (sameStrat) return { baseline: sameStrat, target: candidateTarget }
    }
  }

  const target =
    preferredEligibleTarget ??
    candidates.find((batch) => batch.batchExtractionId === preferredTargetId) ??
    candidates[0] ??
    null
  const isOther = (batch: BatchExtraction) => batch.batchExtractionId !== target?.batchExtractionId
  // R9-6: Prefer the newest distinct eligible baseline sharing the target strategy and at least one
  // comparable document, before falling back to same-strategy or any other available batch.
  const baseline =
    (target ? findCompatibleBaseline(target) : null) ??
    (target ? findSameStrategyBaseline(target) : null) ??
    candidates.find(isOther) ??
    newestFirst.find(isOther) ??
    target
  return { baseline, target }
}

function changeMatchesColumnScopeAndPresence(
  change: SchemaRevisionFieldChange,
  columnDocument: boolean,
  hasBaseline: boolean,
  hasTarget: boolean,
  checkScope = true,
): boolean {
  if (change.parentId !== null) return true
  if (hasBaseline && !hasTarget && !change.before) return false
  if (!hasBaseline && hasTarget && !change.after) return false
  // R24-4: When both sides produced values for a cell/pair (e.g. transitively aligned across an
  // intermediate rename + ID regeneration), never attribute a unilateral top-level `added` or
  // `removed` change from the direct pair diff to the paired cell.
  if (hasBaseline && hasTarget && (!change.before || !change.after)) return false
  // R23-3: Article batches normalize all columns to a single scope (`document: false`), so
  // scope matching applies only to Catalog comparisons while side-presence checks remain active.
  if (!checkScope) return true
  // R10-3: Both supported document-level value sources (`document` and `source-filename`) map to
  // document-scoped columns (`Boolean(node.valueSource)`), matching column construction.
  const beforeMatches = change.before
    ? Boolean(change.before.valueSource) === columnDocument
    : false
  const afterMatches = change.after
    ? Boolean(change.after.valueSource) === columnDocument
    : false
  if (hasBaseline && !hasTarget) return beforeMatches
  if (!hasBaseline && hasTarget) return afterMatches
  return beforeMatches || afterMatches
}

/**
 * R9-3 + R10-2: Resolve the direct and subtree schema changes for a batch column/cell under a specific
 * producing revision pair diff, respecting column scope and side presence so an unmapped admission
 * alias (`column.fieldId`) can never reverse a baseline removal into an unrelated target addition,
 * nor attribute another field's edit to a target-only column.
 */
export function resolveBatchColumnChangesForPair(
  column: Pick<BatchCompareColumn, 'fieldId' | 'baselineFieldId' | 'document'>,
  cell: Pick<
    BatchCompareCell,
    'status' | 'baselineRevisionIds' | 'targetRevisionIds' | 'baselineFieldIds' | 'targetFieldIds'
  >,
  pairDiff: SchemaRevisionDiff,
  pairRef?: BatchCompareRevisionPair | null,
  options?: { checkScope?: boolean },
): {
  directChange: SchemaRevisionFieldChange | null
  subtreeChanges: readonly SchemaRevisionFieldChange[]
} {
  const checkScope = options?.checkScope ?? true
  // R25-4: A unilateral pair whose field survived transitively through an intermediate revision
  // (`bridgedMissingValue: true`) must not attribute the raw endpoint pair diff's unilateral
  // `added` or `removed` change to the cell (the complete revision diff stays in Template Changes).
  if (pairRef?.bridgedMissingValue) {
    return { directChange: null, subtreeChanges: [] }
  }
  const bId = column.baselineFieldId ?? null
  const tId = column.fieldId
  // R14-3: Prefer pair-specific producing field IDs and side presence when available so mixed Catalog
  // records inside a single cell (e.g. Rec 1 A->B and Rec 2 C->B) never cross-contaminate each other.
  const hasPairFieldIds =
    (pairRef?.baselineFieldIds?.length ?? 0) > 0 || (pairRef?.targetFieldIds?.length ?? 0) > 0
  const hasPairPresence =
    pairRef?.hasBaselineProducer !== undefined || pairRef?.hasTargetProducer !== undefined
  const hasBaseline = hasPairPresence
    ? Boolean(pairRef?.hasBaselineProducer)
    : (cell.baselineRevisionIds?.length ?? 0) > 0 || cell.status === 'removed'
  const hasTarget = hasPairPresence
    ? Boolean(pairRef?.hasTargetProducer)
    : (cell.targetRevisionIds?.length ?? 0) > 0 || cell.status === 'added'

  const candidateIds: string[] = []
  const pushUnique = (id: string | null | undefined) => {
    if (id && !candidateIds.includes(id)) candidateIds.push(id)
  }

  const cellBaselineIds = hasPairFieldIds ? (pairRef?.baselineFieldIds ?? []) : (cell.baselineFieldIds ?? [])
  const cellTargetIds = hasPairFieldIds ? (pairRef?.targetFieldIds ?? []) : (cell.targetFieldIds ?? [])

  // R13-3 + R14-3: Prefer actual producing field IDs over any global column alias so an
  // unrelated field's removal (e.g. `book.title` under alias A) is never attributed to a C -> B pair.
  if (cellBaselineIds.length > 0 || cellTargetIds.length > 0) {
    if (!hasBaseline && hasTarget) {
      for (const id of cellTargetIds) pushUnique(id)
    } else if (hasBaseline && !hasTarget) {
      for (const id of cellBaselineIds) {
        pushUnique(pairDiff.beforeIdToAfterId.get(id))
        pushUnique(id)
      }
    } else {
      const targetIdSet = new Set(cellTargetIds)
      for (const id of cellBaselineIds) {
        const mapped = pairDiff.beforeIdToAfterId.get(id)
        if (mapped && (targetIdSet.size === 0 || targetIdSet.has(mapped))) {
          pushUnique(mapped)
        }
      }
      // R24-4: Only fall back to raw endpoint IDs when at least one side has no explicit field IDs
      // (legacy DTOs) or the endpoint itself has a verified direct mapping in `pairDiff`; otherwise
      // a transitively aligned pair without a direct endpoint mapping could pick up unilateral
      // added/removed subtree changes from an unrelated endpoint.
      if (cellBaselineIds.length === 0 || cellTargetIds.length === 0) {
        for (const id of cellTargetIds) pushUnique(id)
        for (const id of cellBaselineIds) {
          const mapped = pairDiff.beforeIdToAfterId.get(id)
          if (!mapped || mapped === id) pushUnique(id)
        }
      }
    }
  } else if (bId && bId !== tId) {
    const mapped = pairDiff.beforeIdToAfterId.get(bId)
    if (!hasBaseline && hasTarget) {
      // R10-2: Target-only cells resolve through their actual target field ID first; reject baseline
      // alias mappings pointing to a different target field (`mapped !== tId`).
      pushUnique(tId)
      if (mapped === tId) pushUnique(bId)
    } else if (hasBaseline && !hasTarget) {
      // Baseline-only cell (e.g. R9-3 removal): follow confirmed mapping if present, else baseline ID first.
      if (mapped) pushUnique(mapped)
      pushUnique(bId)
      pushUnique(tId)
    } else {
      // Paired cell without explicit cell field IDs: only accept global alias `bId` when this specific
      // revision pair confirms `bId -> tId`.
      pushUnique(tId)
      if (mapped === tId) pushUnique(bId)
    }
  } else if (bId) {
    pushUnique(pairDiff.beforeIdToAfterId.get(bId))
    pushUnique(bId)
  } else {
    pushUnique(tId)
    if (hasBaseline) pushUnique(pairDiff.beforeIdToAfterId.get(tId))
  }

  for (const id of candidateIds) {
    const rawDirect = pairDiff.changesById.get(id) ?? null
    const matchedDirect =
      rawDirect && changeMatchesColumnScopeAndPresence(rawDirect, column.document, hasBaseline, hasTarget, checkScope)
        ? rawDirect
        : null
    const rawSubtree = pairDiff.subtreeChangesById.get(id) ?? []
    const matchedSubtree = rawSubtree.filter((ch) =>
      changeMatchesColumnScopeAndPresence(ch, column.document, hasBaseline, hasTarget, checkScope),
    )
    if (matchedDirect || matchedSubtree.length > 0) {
      return { directChange: matchedDirect, subtreeChanges: matchedSubtree }
    }
  }

  return { directChange: null, subtreeChanges: [] }
}

function aggregateRelations(relations: readonly SchemaRelation[]): AggregatedSchemaRelation | null {
  if (relations.length === 0) return null
  const distinct = new Set(relations)
  if (distinct.size === 1) return relations[0]!
  // R5-4: Mixing `unknown` ONLY with `same-definition` (no verified difference) stays `unknown` so unverified
  // records are never rendered as "Definition differs".
  if (distinct.has('unknown') && !distinct.has('different-definition')) return 'unknown'
  return 'mixed'
}

function summarizeCatalogFieldCells(
  fieldId: string,
  rows: readonly ComparedFieldRow[],
): BatchCompareCell {
  const changed = rows.filter((row) => row.status !== 'unchanged' && row.status !== 'unreadable')
  const unreadable = rows.filter((row) => row.status === 'unreadable')

  const baselineRevSet = new Set<string>()
  const targetRevSet = new Set<string>()
  const baselineFieldIdSet = new Set<string>()
  const targetFieldIdSet = new Set<string>()
  const baselineFieldNameSet = new Set<string>()
  const targetFieldNameSet = new Set<string>()
  const pairAccumulators = new Map<
    string,
    {
      baselineRevisionId: string | null
      targetRevisionId: string | null
      baselineFieldIds: Set<string>
      targetFieldIds: Set<string>
      hasBaselineProducer: boolean
      hasTargetProducer: boolean
      bridgedMissingValue: boolean
    }
  >()
  const templateRelations: SchemaRelation[] = []
  const fieldRelations: SchemaRelation[] = []
  let unresolvedMetadata = false
  let pairedRecords = 0
  let unilateralRecords = 0

  // R24-5: Suppress relation aggregation ONLY when every row is uniformly added-in-template OR
  // uniformly removed-in-template (matching aggregate cell status 'added'/'removed'). Mixed-direction
  // verified additions + removals keep their verified aggregate relation ('different-definition').
  const isUniformAddedInTemplate =
    rows.length > 0 &&
    rows.every(
      (row) =>
        row.status === 'added' &&
        row.producerComparison.kind === 'unilateral' &&
        row.producerComparison.fieldSchemaStatus === 'added-in-template',
    )
  const isUniformRemovedInTemplate =
    rows.length > 0 &&
    rows.every(
      (row) =>
        row.status === 'removed' &&
        row.producerComparison.kind === 'unilateral' &&
        row.producerComparison.fieldSchemaStatus === 'removed-in-template',
    )
  const hasOnlyAddedOrRemoved = isUniformAddedInTemplate || isUniformRemovedInTemplate

  for (const row of rows) {
    const bRev = isProducingValue(row.baseline.value) ? row.baseline.schemaRevisionId : null
    const tRev = isProducingValue(row.target.value) ? row.target.schemaRevisionId : null
    if (bRev) baselineRevSet.add(bRev)
    if (tRev) targetRevSet.add(tRev)
    if (row.baseline.value && isProducingValue(row.baseline.value)) {
      if (row.baseline.value.fieldId) baselineFieldIdSet.add(row.baseline.value.fieldId)
      if (row.baselineFieldName) baselineFieldNameSet.add(row.baselineFieldName)
    }
    if (row.target.value && isProducingValue(row.target.value)) {
      if (row.target.value.fieldId) targetFieldIdSet.add(row.target.value.fieldId)
      if (row.targetFieldName) targetFieldNameSet.add(row.targetFieldName)
    }

    // R3-7: Transport the actual resolved comparison pair (including unilateral producer/context pairs)
    // separately from raw value revision IDs so unprocessed placeholders never leak into revisionPairs.
    let comparedPair: BatchCompareRevisionPair | null = null
    if (row.producerComparison.kind === 'paired') {
      if (bRev || tRev) comparedPair = { baselineRevisionId: bRev, targetRevisionId: tRev }
    } else if (row.producerComparison.kind === 'unilateral') {
      const explicitPair = row.producerComparison.comparedRevisionPair
      if (explicitPair && (explicitPair.baselineRevisionId || explicitPair.targetRevisionId)) {
        comparedPair = {
          baselineRevisionId: explicitPair.baselineRevisionId,
          targetRevisionId: explicitPair.targetRevisionId,
        }
      } else if (bRev || tRev) {
        comparedPair = { baselineRevisionId: bRev, targetRevisionId: tRev }
      }
    }
    if (comparedPair) {
      const rowHasB = Boolean(row.baseline.value && isProducingValue(row.baseline.value))
      const rowHasT = Boolean(row.target.value && isProducingValue(row.target.value))
      // R25-4: Preserve transitively surviving unilateral `missing-value` classification so Batch UI
      // and export do not misread the raw endpoint diff as a verified template removal or addition.
      const rowBridgedMissing =
        row.producerComparison.kind === 'unilateral' &&
        row.producerComparison.fieldSchemaStatus === 'missing-value' &&
        row.producerComparison.templateRelation === 'unknown'
      // R16-2 + R25-4: Include producer-side presence and bridged-missing status in the accumulator key so
      // paired records, genuine unilateral removals/additions, and bridged missing-value records stay distinct.
      const pairKey = `${comparedPair.baselineRevisionId ?? ''}->${comparedPair.targetRevisionId ?? ''}::${rowHasB ? 1 : 0}:${rowHasT ? 1 : 0}:${rowBridgedMissing ? 1 : 0}`
      let acc = pairAccumulators.get(pairKey)
      if (!acc) {
        acc = {
          baselineRevisionId: comparedPair.baselineRevisionId,
          targetRevisionId: comparedPair.targetRevisionId,
          baselineFieldIds: new Set<string>(),
          targetFieldIds: new Set<string>(),
          hasBaselineProducer: rowHasB,
          hasTargetProducer: rowHasT,
          bridgedMissingValue: rowBridgedMissing,
        }
        pairAccumulators.set(pairKey, acc)
      }
      if (rowHasB && row.baseline.value?.fieldId) {
        acc.baselineFieldIds.add(row.baseline.value.fieldId)
      }
      if (rowHasT && row.target.value?.fieldId) {
        acc.targetFieldIds.add(row.target.value.fieldId)
      }
    }
    if (row.producerComparison.kind === 'paired') {
      pairedRecords += 1
      templateRelations.push(row.producerComparison.templateRelation)
      fieldRelations.push(row.producerComparison.fieldRelation)
      if (row.producerComparison.unresolvedMetadata) unresolvedMetadata = true
    } else if (row.producerComparison.kind === 'unilateral') {
      unilateralRecords += 1
      if (!hasOnlyAddedOrRemoved) {
        templateRelations.push(row.producerComparison.templateRelation)
        fieldRelations.push(row.producerComparison.fieldRelation)
      }
      if (row.producerComparison.unresolvedMetadata) unresolvedMetadata = true
    } else if (isRowRelationUnavailable(row)) {
      // R22-4: Include unavailable `no-producers` rows (e.g. unprocessed on both sides) in relation
      // aggregation so mixed processed + unprocessed Catalog cells never falsely report `'same-definition'`.
      templateRelations.push('unknown')
      fieldRelations.push('unknown')
      if (row.producerComparison.unresolvedMetadata) unresolvedMetadata = true
    } else if (row.producerComparison.unresolvedMetadata) {
      unresolvedMetadata = true
    }
  }

  const revisionPairs: BatchCompareRevisionPair[] = [...pairAccumulators.values()].map((acc) => ({
    baselineRevisionId: acc.baselineRevisionId,
    targetRevisionId: acc.targetRevisionId,
    baselineFieldIds: [...acc.baselineFieldIds],
    targetFieldIds: [...acc.targetFieldIds],
    hasBaselineProducer: acc.hasBaselineProducer,
    hasTargetProducer: acc.hasTargetProducer,
    ...(acc.bridgedMissingValue ? { bridgedMissingValue: true } : {}),
  }))

  // R21-2: Include `no-producers` rows (e.g. unprocessed on both sides) via the shared predicate so
  // Batch Documents and Summary unknown-relation counts match the Comparison sheet `'Unavailable'` label.
  const hasUnknownRelation =
    templateRelations.includes('unknown') ||
    fieldRelations.includes('unknown') ||
    rows.some((row) => isRowRelationUnavailable(row))

  const provenanceFields = {
    baselineFieldIds: [...baselineFieldIdSet],
    targetFieldIds: [...targetFieldIdSet],
    baselineFieldNames: [...baselineFieldNameSet],
    targetFieldNames: [...targetFieldNameSet],
    baselineRevisionIds: [...baselineRevSet],
    targetRevisionIds: [...targetRevSet],
    revisionPairs,
    templateRelation: aggregateRelations(templateRelations),
    fieldRelation: aggregateRelations(fieldRelations),
    hasUnknownRelation,
    unresolvedMetadata,
    pairedRecords,
    unilateralRecords,
  }

  if (rows.length === 1) {
    const only = rows[0]!
    return {
      fieldId,
      status: only.status,
      baselineSummary: only.baseline.activeText,
      targetSummary: only.target.activeText,
      changedRecords: changed.length,
      unreadableRecords: unreadable.length,
      totalRecords: 1,
      compositeEntries: only.compositeEntries,
      ...provenanceFields,
    }
  }
  const firstChanged = changed[0] ?? rows[0]!
  const baselineFilled = rows.filter((r) => r.baseline.present).length
  const targetFilled = rows.filter((r) => r.target.present).length
  // R8-4: When no record has a confirmed change, any unreadable/unprocessed record makes the aggregate
  // partially unavailable ('unreadable') rather than claiming all records are 'unchanged'.
  const status: ValueDiffStatus =
    changed.length === 0
      ? unreadable.length > 0
        ? 'unreadable'
        : 'unchanged'
      : rows.every((r) => r.status === 'added')
        ? 'added'
        : rows.every((r) => r.status === 'removed')
          ? 'removed'
          : 'changed'
  return {
    fieldId,
    status,
    baselineSummary:
      changed.length === 1
        ? firstChanged.baseline.activeText
        : `${baselineFilled} of ${rows.length} filled`,
    targetSummary:
      changed.length === 1
        ? firstChanged.target.activeText
        : `${targetFilled} of ${rows.length} filled`,
    changedRecords: changed.length,
    unreadableRecords: unreadable.length,
    totalRecords: rows.length,
    compositeEntries: changed.length === 1 ? firstChanged.compositeEntries : null,
    ...provenanceFields,
  }
}

export function summarizeBatchCompareRows(rows: readonly BatchCompareDocumentRow[]): BatchCompareStats {
  const shared = rows.filter((row) => row.alignment === 'shared')
  let definitionOnlyDocs = 0
  let unknownRelationCells = 0
  for (const row of shared) {
    if ((row.definitionOnlyDiffCount ?? 0) > 0 && row.changedCount === 0) definitionOnlyDocs += 1
    unknownRelationCells += row.unknownRelationCount ?? 0
  }
  return {
    sharedDocs: shared.length,
    unavailableDocs: rows.filter((row) => row.alignment === 'unavailable').length,
    onlyBaselineDocs: rows.filter((row) => row.alignment === 'only-in-baseline').length,
    onlyTargetDocs: rows.filter((row) => row.alignment === 'only-in-target').length,
    changedDocs: shared.filter((row) => row.changedCount > 0).length,
    changedValues: shared.reduce((sum, row) => sum + row.changedCount, 0),
    missingBaseline: shared.reduce((sum, row) => sum + row.missingBaseline, 0),
    missingTarget: shared.reduce((sum, row) => sum + row.missingTarget, 0),
    recordsBaseline: shared.reduce((sum, row) => sum + row.recordsBaseline, 0),
    recordsTarget: shared.reduce((sum, row) => sum + row.recordsTarget, 0),
    definitionOnlyDocs,
    unknownRelationCells,
  }
}

function countMissingInPage(page: DurablePage, basis: ComparisonBasis): number {
  let count = 0
  for (const value of page.values) {
    if (isRetiredNativePlaceholder(value)) continue
    if (value.processing !== 'absent') continue
    if (basis === 'reviewed' && value.correction?.decision.action === 'EDITED') continue
    count += 1
  }
  return count
}

function unavailableSharedCut(
  earlier: BatchExtractionMember,
  later: BatchExtractionMember,
  earlierPage: DurablePage | null,
  laterPage: DurablePage | null,
  baselineStrategy: 'ARTICLE' | 'CATALOG',
  targetStrategy: 'ARTICLE' | 'CATALOG',
): string | undefined {
  if (baselineStrategy !== targetStrategy) {
    return 'Cannot compare Article and Catalog batches.'
  }
  const earlierFailed = earlier.executionStatus === 'FAILED' || earlierPage?.status === 'FAILED'
  const laterFailed = later.executionStatus === 'FAILED' || laterPage?.status === 'FAILED'
  if (earlierFailed && laterFailed) return 'Both extractions failed.'
  if (earlierFailed) return 'Earlier extraction failed.'
  if (laterFailed) return 'Later extraction failed.'
  const earlierComparable = canCompareBatchMember(earlier, baselineStrategy)
  const laterComparable = canCompareBatchMember(later, targetStrategy)
  const earlierHasCut =
    Boolean(earlierPage) &&
    (Boolean(earlierPage!.snapshotVersion) ||
      (baselineStrategy === 'CATALOG' && earlier.executionStatus === 'COMPLETED'))
  const laterHasCut =
    Boolean(laterPage) &&
    (Boolean(laterPage!.snapshotVersion) ||
      (targetStrategy === 'CATALOG' && later.executionStatus === 'COMPLETED'))
  if (!earlierComparable || !laterComparable || !earlierHasCut || !laterHasCut) {
    return 'Saved results are not available in both rounds.'
  }
}

export function diffBatchExtractions(options: {
  baseline: BatchExtraction
  target: BatchExtraction
  baselinePages: ReadonlyMap<string, DurablePage>
  targetPages: ReadonlyMap<string, DurablePage>
  baselineSchema: SchemaRevision | null
  targetSchema: SchemaRevision | null
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
  fallbackSchemaTreesBySelectionId?: ReadonlyMap<string, SchemaDefinitionLike> | null
  basis?: ComparisonBasis
  documentName: (sourceDocumentId: string) => string
}): BatchComparisonResult {
  const {
    baseline,
    target,
    baselinePages: rawBaselinePages,
    targetPages: rawTargetPages,
    baselineSchema,
    targetSchema,
    revisionsById = null,
    fallbackSchemaTreesBySelectionId = null,
    basis = 'model',
    documentName,
  } = options

  // Isolate each side's page map strictly to its own members even if a caller supplies a shared map.
  const baselineMemberIds = new Set(baseline.members.map((m) => m.extractionId))
  const targetMemberIds = new Set(target.members.map((m) => m.extractionId))
  const baselinePages = new Map<string, DurablePage>()
  for (const [id, page] of rawBaselinePages) {
    if (baselineMemberIds.has(id)) baselinePages.set(id, page)
  }
  const targetPages = new Map<string, DurablePage>()
  for (const [id, page] of rawTargetPages) {
    if (targetMemberIds.has(id)) targetPages.set(id, page)
  }

  const mergedRevisions = new Map<string, SchemaRevision>()
  if (revisionsById) {
    for (const [id, rev] of revisionsById) mergedRevisions.set(id, rev)
  }
  if (baselineSchema) mergedRevisions.set(baselineSchema.schemaRevisionId, baselineSchema)
  if (targetSchema) mergedRevisions.set(targetSchema.schemaRevisionId, targetSchema)

  const fallbackDefinitionsByRevisionId = new Map<string, SchemaDefinitionLike>()
  if (fallbackSchemaTreesBySelectionId && fallbackSchemaTreesBySelectionId.size > 0) {
    for (const page of [...baselinePages.values(), ...targetPages.values()]) {
      if (
        page.schemaRevisionId &&
        !mergedRevisions.has(page.schemaRevisionId) &&
        !fallbackDefinitionsByRevisionId.has(page.schemaRevisionId) &&
        page.selectionId
      ) {
        const tree = fallbackSchemaTreesBySelectionId.get(page.selectionId)
        if (tree) fallbackDefinitionsByRevisionId.set(page.schemaRevisionId, tree)
      }
      for (const value of page.values) {
        if (isRetiredNativePlaceholder(value)) continue
        if (
          value.schemaRevisionId &&
          !mergedRevisions.has(value.schemaRevisionId) &&
          !fallbackDefinitionsByRevisionId.has(value.schemaRevisionId) &&
          value.selectionId
        ) {
          const tree = fallbackSchemaTreesBySelectionId.get(value.selectionId)
          if (tree) fallbackDefinitionsByRevisionId.set(value.schemaRevisionId, tree)
        }
      }
    }
  }
  const resolveDefinition = (revId: string): SchemaDefinitionLike | undefined =>
    mergedRevisions.get(revId) ?? fallbackDefinitionsByRevisionId.get(revId)

  // Collect all participating definitions and observed nodes to build the batch-wide coexistence
  // checker (R28-4) BEFORE any pair diff or equivalence graph runs so coexisting distinct fields
  // (including nested descendants or observed nodes from unavailable revisions) can never be merged.
  const participatingDefsById = new Map<string, SchemaDefinitionLike>()
  const batchObservedNodesByRev = new Map<string, SchemaDefinitionLike['schemaNodes'][number][]>()
  const addParticipatingDef = (revId: string | null | undefined) => {
    if (!revId || participatingDefsById.has(revId)) return
    const def = resolveDefinition(revId)
    if (def) participatingDefsById.set(revId, def)
  }
  const collectPageCoexistence = (page: DurablePage) => {
    addParticipatingDef(page.schemaRevisionId)
    for (const revId of producingRevisionIdsForPage(page)) {
      addParticipatingDef(revId)
    }
    for (const value of page.values) {
      // R29-4 + R30-2: Include non-retired unprocessed/failed nodes for coexistence checks and alignment only.
      if (isRetiredNativePlaceholder(value) || !value.schemaRevisionId || !value.node) continue
      addParticipatingDef(value.schemaRevisionId)
      let bucket = batchObservedNodesByRev.get(value.schemaRevisionId)
      if (!bucket) {
        bucket = []
        batchObservedNodesByRev.set(value.schemaRevisionId, bucket)
      }
      bucket.push(value.node)
    }
  }
  if (baselineSchema) participatingDefsById.set(baselineSchema.schemaRevisionId, baselineSchema)
  if (targetSchema) participatingDefsById.set(targetSchema.schemaRevisionId, targetSchema)
  for (const page of baselinePages.values()) collectPageCoexistence(page)
  for (const page of targetPages.values()) collectPageCoexistence(page)

  const batchCoexistAsDistinctFields = buildCoexistenceChecker({
    defsById: participatingDefsById,
    observedNodesByRev: batchObservedNodesByRev,
  })
  // R31-1: Track top-level-only coexistence separately so splitting anchored column entries splits
  // genuinely coexisting top-level fields (`A` and `B` in `{ A:title, B:headline }`) without splitting
  // an anchored top-level column whose older alias was reparented into a nested child (`R14-3`).
  const topLevelIdsByRev = new Map<string, Set<string>>()
  const topBucketFor = (revId: string): Set<string> => {
    let bucket = topLevelIdsByRev.get(revId)
    if (!bucket) {
      bucket = new Set<string>()
      topLevelIdsByRev.set(revId, bucket)
    }
    return bucket
  }
  for (const [revId, def] of participatingDefsById) {
    const bucket = topBucketFor(revId)
    for (const node of def.schemaNodes) {
      if (node.id) bucket.add(node.id)
    }
  }
  for (const [revId, nodes] of batchObservedNodesByRev) {
    const bucket = topBucketFor(revId)
    for (const node of nodes) {
      if (node.id) bucket.add(node.id)
    }
  }
  const topRevsByFieldId = new Map<string, Set<string>>()
  for (const [revId, revSet] of topLevelIdsByRev) {
    for (const fieldId of revSet) {
      let revs = topRevsByFieldId.get(fieldId)
      if (!revs) {
        revs = new Set<string>()
        topRevsByFieldId.set(fieldId, revs)
      }
      revs.add(revId)
    }
  }
  const topLevelCoexistAsDistinctFields = (idA: string, idB: string): boolean => {
    if (!idA || !idB || idA === idB) return false
    const revsA = topRevsByFieldId.get(idA)
    const revsB = topRevsByFieldId.get(idB)
    if (!revsA || !revsB) return false
    const [smaller, larger] = revsA.size <= revsB.size ? [revsA, revsB] : [revsB, revsA]
    for (const revId of smaller) {
      if (larger.has(revId)) return true
    }
    return false
  }

  // R31-3: Build a batch-wide nested transitive graph over `participatingDefsById` so `schemaDiff`,
  // per-document `diffExtractionResults`, and client-side DTO `hydrate()` all apply the exact same
  // nested rename alignment.
  const directBatchDiffCache = new Map<string, ReadonlyMap<string, string>>()
  const getDirectBatchMap = (aId: string, bId: string): ReadonlyMap<string, string> | null => {
    const key = `${aId}::${bId}`
    const cached = directBatchDiffCache.get(key)
    if (cached) return cached
    const aDef = participatingDefsById.get(aId)
    const bDef = participatingDefsById.get(bId)
    if (!aDef || !bDef) return null
    const map = diffSchemaRevisions(aDef, bDef, {
      coexistAsDistinctFields: batchCoexistAsDistinctFields,
    }).beforeIdToAfterId
    directBatchDiffCache.set(key, map)
    return map
  }
  const batchGraph = buildTransitiveFieldGraph({
    defsById: participatingDefsById,
    observedNodesByRev: batchObservedNodesByRev,
    extraCoexistAsDistinctFields: batchCoexistAsDistinctFields,
    directBeforeToAfter: getDirectBatchMap,
    normalizeScope: baseline.strategy === 'ARTICLE' && target.strategy === 'ARTICLE',
  })

  // R32-1: Detect any top-level field ID `X` that directly maps to two distinct top-level-coexisting
  // field IDs (`A` and `B`) across participating revisions (e.g. `C <-> A` in r1 and `C <-> B` in r2
  // where `{A, B}` coexist). Such contested IDs must neither be aliased onto one side in global column
  // slots nor absorb/remap unilateral rows into one arbitrary side when batches are swapped.
  const contestedTopLevelFieldIds = new Set<string>()
  const participatingRevIdList = [...participatingDefsById.keys()].sort()
  if (participatingRevIdList.length >= 2) {
    const mappedPartnersById = new Map<string, Set<string>>()
    const recordPartner = (fromId: string, toId: string) => {
      if (!fromId || !toId || fromId === toId) return
      let set = mappedPartnersById.get(fromId)
      if (!set) {
        set = new Set()
        mappedPartnersById.set(fromId, set)
      }
      set.add(toId)
    }
    for (let i = 0; i < participatingRevIdList.length; i += 1) {
      const rA = participatingRevIdList[i]!
      const topA = topLevelIdsByRev.get(rA)
      for (let j = i + 1; j < participatingRevIdList.length; j += 1) {
        const rB = participatingRevIdList[j]!
        const topB = topLevelIdsByRev.get(rB)
        if (!topA || !topB) continue
        const mAB = getDirectBatchMap(rA, rB)
        if (mAB) {
          for (const [uId, vId] of mAB) {
            if (topA.has(uId) && topB.has(vId)) {
              recordPartner(uId, vId)
              recordPartner(vId, uId)
            }
          }
        }
        const mBA = getDirectBatchMap(rB, rA)
        if (mBA) {
          for (const [vId, uId] of mBA) {
            if (topA.has(uId) && topB.has(vId)) {
              recordPartner(uId, vId)
              recordPartner(vId, uId)
            }
          }
        }
      }
    }
    for (const [fieldId, partners] of mappedPartnersById) {
      if (partners.size < 2) continue
      const list = [...partners]
      let contested = false
      for (let i = 0; i < list.length && !contested; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          if (topLevelCoexistAsDistinctFields(list[i]!, list[j]!)) {
            contested = true
            break
          }
        }
      }
      if (contested) contestedTopLevelFieldIds.add(fieldId)
    }
  }

  const schemaDiff =
    baselineSchema && targetSchema
      ? (() => {
          const nestedExtra = batchGraph.mapNestedOnlyBetween(
            baselineSchema.schemaRevisionId,
            targetSchema.schemaRevisionId,
          )
          return diffSchemaRevisions(baselineSchema, targetSchema, {
            coexistAsDistinctFields: batchCoexistAsDistinctFields,
            ...(nestedExtra && nestedExtra.size > 0 ? { extraBeforeToAfter: nestedExtra } : {}),
          })
        })()
      : null

  // Align fields across baseline and target (document fields first, matching BatchReviewGrid) with deterministic ordering.
  const orderedPagesForSide = (members: readonly BatchExtractionMember[], pages: ReadonlyMap<string, DurablePage>) =>
    [...members]
      .sort((a, b) => a.sourceDocumentId.localeCompare(b.sourceDocumentId) || a.extractionId.localeCompare(b.extractionId))
      .map((m) => pages.get(m.extractionId))
      .filter((page): page is DurablePage => Boolean(page))

  const isCatalogBatch = baseline.strategy === 'CATALOG' || target.strategy === 'CATALOG'
  const collectBatchDescriptors = (
    schema: SchemaRevision | null,
    orderedPages: readonly DurablePage[],
    documentOnly: boolean | null,
  ): FieldDescriptor[] => {
    const seen = new Set<string>()
    const list: FieldDescriptor[] = []
    const add = (id: string, name: string, document: boolean) => {
      const normalizedDoc = documentOnly === null ? false : document
      if (documentOnly !== null && document !== documentOnly) return
      if (seen.has(id)) return
      seen.add(id)
      list.push({ id, name, document: normalizedDoc })
    }
    // Prefer producing values first so historical names/scopes are preserved over admission pin schemas.
    for (const page of orderedPages) {
      for (const value of page.values) {
        if (isRetiredNativePlaceholder(value)) continue
        add(value.fieldId, value.node.name, Boolean(value.node.valueSource))
      }
    }
    for (const node of schema?.schemaNodes ?? []) add(node.id, node.name, Boolean(node.valueSource))
    return list
  }

  const orderedBasePages = orderedPagesForSide(baseline.members, baselinePages)
  const orderedTargetPages = orderedPagesForSide(target.members, targetPages)
  // R22-5: Normalize Article descriptors to a single scope (matching Document Compare) so converting an
  // Article scalar with `valueSource: 'document'` into an object never splits into duplicate empty columns.
  const baseDoc = isCatalogBatch ? collectBatchDescriptors(baselineSchema, orderedBasePages, true) : []
  const targetDoc = isCatalogBatch ? collectBatchDescriptors(targetSchema, orderedTargetPages, true) : []
  const baseRec = collectBatchDescriptors(baselineSchema, orderedBasePages, isCatalogBatch ? false : null)
  const targetRec = collectBatchDescriptors(targetSchema, orderedTargetPages, isCatalogBatch ? false : null)

  const baselineByDoc = new Map(baseline.members.map((m) => [m.sourceDocumentId, m]))
  const targetByDoc = new Map(target.members.map((m) => [m.sourceDocumentId, m]))

  const orderedDocIds: string[] = []
  const seenDocs = new Set<string>()
  for (const member of target.members) {
    if (!seenDocs.has(member.sourceDocumentId)) {
      seenDocs.add(member.sourceDocumentId)
      orderedDocIds.push(member.sourceDocumentId)
    }
  }
  for (const member of baseline.members) {
    if (!seenDocs.has(member.sourceDocumentId)) {
      seenDocs.add(member.sourceDocumentId)
      orderedDocIds.push(member.sourceDocumentId)
    }
  }

  const allUnresolvedRevisions = new Set<string>()
  const pairDiffByKey = new Map<string, RevisionPairDiff>()
  const sharedBaselineProducing = new Set<string>()
  const sharedTargetProducing = new Set<string>()

  const pairMapCache = new Map<string, ReadonlyMap<string, string>>()
  const beforeToAfterFor = (bRevId: string, tRevId: string): ReadonlyMap<string, string> | null => {
    const cacheKey = `${bRevId}::${tRevId}`
    const cached = pairMapCache.get(cacheKey)
    if (cached) return cached
    const bDef = resolveDefinition(bRevId)
    const tDef = resolveDefinition(tRevId)
    if (!bDef || !tDef) return null
    const map = diffSchemaRevisions(bDef, tDef, {
      coexistAsDistinctFields: batchCoexistAsDistinctFields,
    }).beforeIdToAfterId
    pairMapCache.set(cacheKey, map)
    return map
  }

  // Pass 1: compute per-document diffs and document-local symmetric transitive graphs.
  type RawScopedRow = {
    row: ComparedFieldRow
    isDocScope: boolean
    groupKey: string
  }
  type PreparedDoc = {
    sourceDocumentId: string
    baseMember: BatchExtractionMember | null
    targetMember: BatchExtractionMember | null
    basePage: DurablePage | null
    targetPage: DurablePage | null
    unavailableReason: string | undefined
    alignment: BatchCompareDocumentRow['alignment']
    diff: ExtractionResultDiff | null
    docGraph: ReturnType<typeof buildTransitiveFieldGraph> | null
    recordsBaseline: number
    recordsTarget: number
    missingBaseline: number
    missingTarget: number
    baselineProducingRevisionIds: readonly string[]
    targetProducingRevisionIds: readonly string[]
    unresolvedRevisionIds: readonly string[]
    definitionOnlyDiffCount: number
    rawRows: RawScopedRow[]
  }

  const preparedDocs: PreparedDoc[] = orderedDocIds.map((sourceDocumentId) => {
    const baseMember = baselineByDoc.get(sourceDocumentId) ?? null
    const targetMember = targetByDoc.get(sourceDocumentId) ?? null
    const basePage = baseMember ? baselinePages.get(baseMember.extractionId) ?? null : null
    const targetPage = targetMember ? targetPages.get(targetMember.extractionId) ?? null : null
    const unavailableReason =
      baseMember && targetMember
        ? unavailableSharedCut(baseMember, targetMember, basePage, targetPage, baseline.strategy, target.strategy)
        : undefined
    const alignment: BatchCompareDocumentRow['alignment'] =
      baseMember && targetMember
        ? unavailableReason
          ? 'unavailable'
          : 'shared'
        : baseMember
          ? 'only-in-baseline'
          : 'only-in-target'

    let diff: ExtractionResultDiff | null = null
    let docGraph: ReturnType<typeof buildTransitiveFieldGraph> | null = null
    let recordsBaseline = 0
    let recordsTarget = 0
    let missingBaseline = 0
    let missingTarget = 0
    let baselineProducingRevisionIds: readonly string[] = []
    let targetProducingRevisionIds: readonly string[] = []
    let unresolvedRevisionIds: readonly string[] = []
    let definitionOnlyDiffCount = 0
    const rawRows: RawScopedRow[] = []

    if (alignment === 'shared' && baseMember && targetMember && basePage && targetPage) {
      const strategy = target.strategy === 'CATALOG' || baseline.strategy === 'CATALOG' ? 'CATALOG' : 'ARTICLE'
      const resolvedBaselineSchema =
        mergedRevisions.get(basePage.schemaRevisionId) ??
        (baselineSchema && baselineSchema.schemaRevisionId === basePage.schemaRevisionId ? baselineSchema : null)
      const resolvedTargetSchema =
        mergedRevisions.get(targetPage.schemaRevisionId) ??
        (targetSchema && targetSchema.schemaRevisionId === targetPage.schemaRevisionId ? targetSchema : null)
      diff = diffExtractionResults({
        baselinePage: basePage,
        targetPage,
        revisionsById: mergedRevisions,
        fallbackSchemaTreesBySelectionId,
        baselineSchema: resolvedBaselineSchema,
        targetSchema: resolvedTargetSchema,
        baselineContextRevisionId: basePage.schemaRevisionId,
        targetContextRevisionId: targetPage.schemaRevisionId,
        baselineContextSelectionId: basePage.selectionId ?? null,
        targetContextSelectionId: targetPage.selectionId ?? null,
        strategy,
        baselineStrategy: baseline.strategy,
        targetStrategy: target.strategy,
        basis,
        sameSourceGeneration:
          baseMember.sourceRepresentationRevisionId === targetMember.sourceRepresentationRevisionId,
        extraCoexistAsDistinctFields: batchCoexistAsDistinctFields,
        extraBridgeDefinitions: participatingDefsById,
      })
      recordsBaseline = diff.stats.recordsBaseline
      recordsTarget = diff.stats.recordsTarget
      missingBaseline = countMissingInPage(basePage, basis)
      missingTarget = countMissingInPage(targetPage, basis)
      baselineProducingRevisionIds = diff.producingRevisions.baseline
      targetProducingRevisionIds = diff.producingRevisions.target
      unresolvedRevisionIds = diff.unresolvedRevisionIds
      definitionOnlyDiffCount = diff.stats.definitionOnlyDiff
      for (const id of baselineProducingRevisionIds) sharedBaselineProducing.add(id)
      for (const id of targetProducingRevisionIds) sharedTargetProducing.add(id)
      for (const id of unresolvedRevisionIds) allUnresolvedRevisions.add(id)
      for (const pair of diff.revisionPairDiffs) {
        const key = `${pair.baselineRevisionId}::${pair.targetRevisionId}`
        if (!pairDiffByKey.has(key)) pairDiffByKey.set(key, pair)
      }

      const baselineContextRevId = basePage.schemaRevisionId ?? null
      const targetContextRevId = targetPage.schemaRevisionId ?? null
      const docDefsById = new Map<string, SchemaDefinitionLike>()
      const addDocDef = (revId: string | null | undefined) => {
        if (!revId || docDefsById.has(revId)) return
        const def = resolveDefinition(revId)
        if (def) docDefsById.set(revId, def)
      }
      for (const revId of [
        ...baselineProducingRevisionIds,
        ...targetProducingRevisionIds,
        baselineContextRevId,
        targetContextRevId,
      ]) {
        addDocDef(revId)
      }
      const docObservedNodesByRev = new Map<string, SchemaDefinitionLike['schemaNodes'][number][]>()
      for (const page of [basePage, targetPage]) {
        for (const value of page.values) {
          if (isRetiredNativePlaceholder(value) || !value.schemaRevisionId || !value.node) continue
          addDocDef(value.schemaRevisionId)
          let bucket = docObservedNodesByRev.get(value.schemaRevisionId)
          if (!bucket) {
            bucket = []
            docObservedNodesByRev.set(value.schemaRevisionId, bucket)
          }
          bucket.push(value.node)
        }
      }
      docGraph = buildTransitiveFieldGraph({
        defsById: docDefsById,
        observedNodesByRev: docObservedNodesByRev,
        extraCoexistAsDistinctFields: batchCoexistAsDistinctFields,
        directBeforeToAfter: beforeToAfterFor,
        normalizeScope: !isCatalogBatch,
      })
      for (const row of diff.documentRows) {
        rawRows.push({ row, isDocScope: isCatalogBatch, groupKey: 'doc' })
      }
      for (const rec of diff.records) {
        const gKey = `rec:${rec.key}`
        for (const row of rec.rows) {
          rawRows.push({ row, isDocScope: false, groupKey: gKey })
        }
      }
    }

    return {
      sourceDocumentId,
      baseMember,
      targetMember,
      basePage,
      targetPage,
      unavailableReason,
      alignment,
      diff,
      docGraph,
      recordsBaseline,
      recordsTarget,
      missingBaseline,
      missingTarget,
      baselineProducingRevisionIds,
      targetProducingRevisionIds,
      unresolvedRevisionIds,
      definitionOnlyDiffCount,
      rawRows,
    }
  })

  // Symmetric-by-construction column grouping:
  // For each scope (`doc:` / `rec:`), build an undirected equivalence graph over non-contested field IDs
  // from swap-invariant row endpoints, document-level transitive graphs, and non-conflicting mutual
  // admission mappings, enforcing top-level coexistence and intra-record-group exclusions globally.
  // Contested field IDs stay isolated as standalone columns or deterministic unordered pairs, so
  // Forward and Swapped comparisons always produce identical column partitions and record counts.
  const allKnownRawIds = new Set<string>([
    ...baseDoc.map((d) => d.id),
    ...targetDoc.map((d) => d.id),
    ...baseRec.map((d) => d.id),
    ...targetRec.map((d) => d.id),
  ])
  for (const revSet of topLevelIdsByRev.values()) {
    for (const id of revSet) allKnownRawIds.add(id)
  }
  const doublyContestedPairIdCache = new Map<string, string>()
  const contestedPairCanonicalId = (id1: string, id2: string): string => {
    const [first, second] = id1 < id2 ? [id1, id2] : [id2, id1]
    const cacheKey = `${first}\0${second}`
    const cached = doublyContestedPairIdCache.get(cacheKey)
    if (cached) return cached
    let candidate = `${first}::${second}`
    let suffix = 1
    while (allKnownRawIds.has(candidate)) {
      candidate = `pair:${first}::${second}#${suffix}`
      suffix += 1
    }
    allKnownRawIds.add(candidate)
    doublyContestedPairIdCache.set(cacheKey, candidate)
    return candidate
  }

  const sharedDocsSorted = preparedDocs
    .filter((doc) => doc.alignment === 'shared')
    .sort((a, b) => a.sourceDocumentId.localeCompare(b.sourceDocumentId))

  type ColumnSpec = {
    bucketKey: string
    fieldId: string
    baselineFieldId: string | null
    name: string
    displayName: string
    document: boolean
    schemaChange: SchemaRevisionFieldChange | null
    orderTarget: number
    orderBase: number
  }
  const rowBucketKeyByEntry = new Map<RawScopedRow, string>()

  const buildScopeColumnSpecs = (
    isDocScope: boolean,
    baseDescs: readonly FieldDescriptor[],
    targetDescs: readonly FieldDescriptor[],
  ): ColumnSpec[] => {
    const scopePrefix = isDocScope ? 'doc:' : 'rec:'
    const matchesScope = (node: SchemaDefinitionLike['schemaNodes'][number]): boolean =>
      !isCatalogBatch || Boolean(node.valueSource) === isDocScope

    const baseDescById = new Map<string, FieldDescriptor>()
    const baseOrderById = new Map<string, number>()
    baseDescs.forEach((d, idx) => {
      if (!baseDescById.has(d.id)) {
        baseDescById.set(d.id, d)
        baseOrderById.set(d.id, idx)
      }
    })
    const targetDescById = new Map<string, FieldDescriptor>()
    const targetOrderById = new Map<string, number>()
    targetDescs.forEach((d, idx) => {
      if (!targetDescById.has(d.id)) {
        targetDescById.set(d.id, d)
        targetOrderById.set(d.id, idx)
      }
    })

    const baselineAdmIds = new Set<string>()
    for (const node of baselineSchema?.schemaNodes ?? []) {
      if (matchesScope(node)) baselineAdmIds.add(node.id)
    }
    const targetAdmIds = new Set<string>()
    for (const node of targetSchema?.schemaNodes ?? []) {
      if (matchesScope(node)) targetAdmIds.add(node.id)
    }

    const sharedBaselineCtxIds = new Set<string>()
    const sharedTargetCtxIds = new Set<string>()
    const baselineProdIds = new Set<string>()
    const targetProdIds = new Set<string>()
    const producingRevsByFieldId = new Map<string, Set<string>>()
    const recordProducingRev = (fieldId: string, revId: string | null | undefined) => {
      if (!fieldId || !revId) return
      let set = producingRevsByFieldId.get(fieldId)
      if (!set) {
        set = new Set()
        producingRevsByFieldId.set(fieldId, set)
      }
      set.add(revId)
    }

    const nonContestedVertices = new Set<string>()
    const contestedSingles = new Set<string>()
    const addScopeVertex = (id: string) => {
      if (!id) return
      if (contestedTopLevelFieldIds.has(id)) contestedSingles.add(id)
      else nonContestedVertices.add(id)
    }
    for (const d of baseDescs) addScopeVertex(d.id)
    for (const d of targetDescs) addScopeVertex(d.id)

    type RowAtom =
      | { kind: 'field'; fieldId: string }
      | { kind: 'contested-single'; fieldId: string }
      | { kind: 'singly-contested'; fieldId: string; id1: string; id2: string }
      | { kind: 'paired-fields'; id1: string; id2: string }
      | { kind: 'pair'; id1: string; id2: string }
    type ClassifiedEntry = {
      docId: string
      entry: RawScopedRow
      isProducing: boolean
      atom: RowAtom
    }

    const classified: ClassifiedEntry[] = []
    const entriesByDocGroup = new Map<string, ClassifiedEntry[]>()

    for (const doc of sharedDocsSorted) {
      if (doc.basePage?.schemaRevisionId) {
        for (const node of resolveDefinition(doc.basePage.schemaRevisionId)?.schemaNodes ?? []) {
          if (matchesScope(node)) sharedBaselineCtxIds.add(node.id)
        }
      }
      if (doc.targetPage?.schemaRevisionId) {
        for (const node of resolveDefinition(doc.targetPage.schemaRevisionId)?.schemaNodes ?? []) {
          if (matchesScope(node)) sharedTargetCtxIds.add(node.id)
        }
      }
      for (const entry of doc.rawRows) {
        if (entry.isDocScope !== isDocScope) continue
        const row = entry.row
        const bVal =
          row.baseline.value && !isRetiredNativePlaceholder(row.baseline.value) ? row.baseline.value : null
        const tVal =
          row.target.value && !isRetiredNativePlaceholder(row.target.value) ? row.target.value : null
        const bId = bVal?.fieldId ?? null
        const tId = tVal?.fieldId ?? null
        const bProd = isProducingValue(bVal)
        const tProd = isProducingValue(tVal)
        const isProducing = bProd || tProd
        if (bProd && bId) {
          baselineProdIds.add(bId)
          recordProducingRev(bId, bVal!.schemaRevisionId)
        }
        if (tProd && tId) {
          targetProdIds.add(tId)
          recordProducingRev(tId, tVal!.schemaRevisionId)
        }
        if (bId) addScopeVertex(bId)
        if (tId) addScopeVertex(tId)
        if (!bId && !tId && row.fieldId) addScopeVertex(row.fieldId)

        let atom: RowAtom
        if (!bId || !tId || bId === tId) {
          const u = bId ?? tId ?? row.fieldId
          atom = contestedTopLevelFieldIds.has(u)
            ? { kind: 'contested-single', fieldId: u }
            : { kind: 'field', fieldId: u }
        } else {
          const bCont = contestedTopLevelFieldIds.has(bId)
          const tCont = contestedTopLevelFieldIds.has(tId)
          const [id1, id2] = bId < tId ? [bId, tId] : [tId, bId]
          if (bCont && tCont) {
            atom = { kind: 'pair', id1, id2 }
          } else if (bCont !== tCont) {
            atom = { kind: 'singly-contested', fieldId: bCont ? tId : bId, id1, id2 }
          } else if (topLevelCoexistAsDistinctFields(bId, tId)) {
            atom = { kind: 'pair', id1, id2 }
          } else {
            atom = { kind: 'paired-fields', id1, id2 }
          }
        }

        const item: ClassifiedEntry = { docId: doc.sourceDocumentId, entry, isProducing, atom }
        classified.push(item)
        const dgKey = `${doc.sourceDocumentId}\0${entry.groupKey}`
        let groupList = entriesByDocGroup.get(dgKey)
        if (!groupList) {
          groupList = []
          entriesByDocGroup.set(dgKey, groupList)
        }
        groupList.push(item)
      }
    }

    // Intra-group symmetric collision guard for singly-contested rows: if two producing rows in
    // the same record group claim the same non-contested field ID `u`, demote singly-contested rows
    // claiming `u` to explicit pair buckets.
    for (const groupList of entriesByDocGroup.values()) {
      if (groupList.length < 2) continue
      const claimCounts = new Map<string, number>()
      for (const item of groupList) {
        if (!item.isProducing) continue
        if (item.atom.kind === 'field' || item.atom.kind === 'singly-contested') {
          claimCounts.set(item.atom.fieldId, (claimCounts.get(item.atom.fieldId) ?? 0) + 1)
        } else if (item.atom.kind === 'paired-fields') {
          claimCounts.set(item.atom.id1, (claimCounts.get(item.atom.id1) ?? 0) + 1)
          claimCounts.set(item.atom.id2, (claimCounts.get(item.atom.id2) ?? 0) + 1)
        }
      }
      for (const item of groupList) {
        if (item.atom.kind === 'singly-contested' && (claimCounts.get(item.atom.fieldId) ?? 0) > 1) {
          item.atom = { kind: 'pair', id1: item.atom.id1, id2: item.atom.id2 }
        }
      }
    }

    // Build symmetric forbidden pairs (top-level coexistence OR co-occurrence as distinct producing
    // rows within any record group).
    const cooccurAdj = new Map<string, Set<string>>()
    const addSymAdj = (map: Map<string, Set<string>>, u: string, v: string) => {
      if (u === v) return
      let su = map.get(u)
      if (!su) {
        su = new Set()
        map.set(u, su)
      }
      su.add(v)
      let sv = map.get(v)
      if (!sv) {
        sv = new Set()
        map.set(v, sv)
      }
      sv.add(u)
    }
    for (const groupList of entriesByDocGroup.values()) {
      const prodVerticesPerRow: string[][] = []
      for (const item of groupList) {
        if (!item.isProducing) continue
        if (item.atom.kind === 'field' || item.atom.kind === 'singly-contested') {
          prodVerticesPerRow.push([item.atom.fieldId])
        } else if (item.atom.kind === 'paired-fields') {
          prodVerticesPerRow.push([item.atom.id1, item.atom.id2])
        }
      }
      for (let i = 0; i < prodVerticesPerRow.length; i += 1) {
        const listI = prodVerticesPerRow[i]!
        for (let j = i + 1; j < prodVerticesPerRow.length; j += 1) {
          const listJ = prodVerticesPerRow[j]!
          for (const u of listI) {
            for (const v of listJ) {
              if (u !== v) addSymAdj(cooccurAdj, u, v)
            }
          }
        }
      }
    }
    const isForbidden = (u: string, v: string): boolean =>
      u !== v && (topLevelCoexistAsDistinctFields(u, v) || Boolean(cooccurAdj.get(u)?.has(v)))

    // Build symmetric undirected equivalence edges between non-contested vertices.
    const observedAdj = new Map<string, Set<string>>()
    const inferredAdj = new Map<string, Set<string>>()

    // Source 1: Observed paired rows across shared documents.
    for (const item of classified) {
      if (item.atom.kind !== 'paired-fields') continue
      if (isForbidden(item.atom.id1, item.atom.id2)) {
        item.atom = { kind: 'pair', id1: item.atom.id1, id2: item.atom.id2 }
      } else {
        addSymAdj(observedAdj, item.atom.id1, item.atom.id2)
      }
    }

    // Source 2: Document-level verified transitive graph components (`docGraph`).
    for (const doc of sharedDocsSorted) {
      if (!doc.docGraph) continue
      const byRepObj = new Map<object, Set<string>>()
      const recordDocVertex = (revId: string | null | undefined, fieldId: string | null | undefined) => {
        if (!revId || !fieldId || contestedTopLevelFieldIds.has(fieldId)) return
        const rep = doc.docGraph!.representativeFor(revId, fieldId)
        if (!rep) return
        let idSet = byRepObj.get(rep)
        if (!idSet) {
          idSet = new Set()
          byRepObj.set(rep, idSet)
        }
        idSet.add(fieldId)
        nonContestedVertices.add(fieldId)
      }
      for (const page of [doc.basePage, doc.targetPage]) {
        if (!page) continue
        if (page.schemaRevisionId) {
          for (const node of resolveDefinition(page.schemaRevisionId)?.schemaNodes ?? []) {
            if (matchesScope(node)) recordDocVertex(page.schemaRevisionId, node.id)
          }
        }
        for (const value of page.values) {
          if (isRetiredNativePlaceholder(value) || !value.schemaRevisionId || !value.fieldId) continue
          if (isCatalogBatch && Boolean(value.node.valueSource) !== isDocScope) continue
          recordDocVertex(value.schemaRevisionId, value.fieldId)
        }
      }
      for (const idSet of byRepObj.values()) {
        if (idSet.size < 2) continue
        const sortedIds = [...idSet].sort()
        for (let i = 0; i < sortedIds.length; i += 1) {
          for (let j = i + 1; j < sortedIds.length; j += 1) {
            const u = sortedIds[i]!
            const v = sortedIds[j]!
            if (!isForbidden(u, v)) addSymAdj(inferredAdj, u, v)
          }
        }
      }
    }

    // Source 3: Mutually confirmed admission schema mappings (`baselineSchema <-> targetSchema`)
    // when non-conflicting with observed producing revisions.
    if (
      baselineSchema &&
      targetSchema &&
      baselineSchema.schemaRevisionId !== targetSchema.schemaRevisionId
    ) {
      const mBT = getDirectBatchMap(baselineSchema.schemaRevisionId, targetSchema.schemaRevisionId)
      const mTB = getDirectBatchMap(targetSchema.schemaRevisionId, baselineSchema.schemaRevisionId)
      if (mBT && mTB) {
        for (const [u, v] of mBT) {
          if (u === v || mTB.get(v) !== u) continue
          if (!baselineAdmIds.has(u) || !targetAdmIds.has(v)) continue
          if (contestedTopLevelFieldIds.has(u) || contestedTopLevelFieldIds.has(v)) continue
          if (isForbidden(u, v)) continue
          const revsU = producingRevsByFieldId.get(u)
          const revsV = producingRevsByFieldId.get(v)
          let consistent = true
          if (revsU && revsU.size > 0 && revsV && revsV.size > 0) {
            for (const rU of revsU) {
              for (const rV of revsV) {
                if (rU === rV) {
                  consistent = false
                  break
                }
                const dUV = getDirectBatchMap(rU, rV)
                const dVU = getDirectBatchMap(rV, rU)
                const directOk = dUV?.get(u) === v && dVU?.get(v) === u
                const graphOk =
                  batchGraph.mapBetween(rU, rV)?.get(u) === v &&
                  batchGraph.mapBetween(rV, rU)?.get(v) === u
                if (!directOk && !graphOk) {
                  consistent = false
                  break
                }
              }
              if (!consistent) break
            }
          }
          if (consistent) {
            nonContestedVertices.add(u)
            nonContestedVertices.add(v)
            addSymAdj(inferredAdj, u, v)
          }
        }
      }
    }

    // Compute connected components symmetrically, resolving any rare multi-hop conflicted component
    // by dropping inferred edges first and isolating conflict-bridge vertices symmetrically until
    // every finalized component is 100% conflict-free.
    const extractComponents = (
      vertices: Iterable<string>,
      neighborsOf: (u: string) => Iterable<string>,
    ): string[][] => {
      const allowed = new Set(vertices)
      const visited = new Set<string>()
      const out: string[][] = []
      for (const start of [...allowed].sort()) {
        if (visited.has(start)) continue
        const comp: string[] = []
        const queue = [start]
        let head = 0
        visited.add(start)
        while (head < queue.length) {
          const cur = queue[head++]!
          comp.push(cur)
          for (const next of neighborsOf(cur)) {
            if (allowed.has(next) && !visited.has(next)) {
              visited.add(next)
              queue.push(next)
            }
          }
        }
        comp.sort()
        out.push(comp)
      }
      return out
    }
    const componentHasConflict = (comp: readonly string[]): boolean => {
      for (let i = 0; i < comp.length; i += 1) {
        for (let j = i + 1; j < comp.length; j += 1) {
          if (isForbidden(comp[i]!, comp[j]!)) return true
        }
      }
      return false
    }

    const combinedNeighbors = (u: string): string[] => {
      const obs = observedAdj.get(u)
      const inf = inferredAdj.get(u)
      if (!obs && !inf) return []
      if (!inf) return [...obs!]
      if (!obs) return [...inf]
      const merged = new Set<string>(obs)
      for (const v of inf) merged.add(v)
      return [...merged]
    }

    const extraContested = new Set<string>()
    const finalizedComponents: string[][] = []
    const resolveConflictedSubcomponent = (sub: readonly string[]) => {
      if (!componentHasConflict(sub)) {
        finalizedComponents.push([...sub].sort())
        return
      }
      const subSet = new Set(sub)
      // Find bridge vertices whose neighbors inside `sub` include a forbidden pair.
      const bridges = new Set<string>()
      for (const w of sub) {
        const nbrs = [...(observedAdj.get(w) ?? [])].filter((n) => subSet.has(n) && !extraContested.has(n))
        let isBridge = false
        for (let i = 0; i < nbrs.length && !isBridge; i += 1) {
          for (let j = i + 1; j < nbrs.length; j += 1) {
            if (isForbidden(nbrs[i]!, nbrs[j]!)) {
              isBridge = true
              break
            }
          }
        }
        if (isBridge) bridges.add(w)
      }
      if (bridges.size === 0) {
        // Long conflict path without a single 2-hop bridge: isolate internal degree >= 2 vertices
        // (or all vertices in `sub` if none).
        for (const w of sub) {
          const deg = [...(observedAdj.get(w) ?? [])].filter((n) => subSet.has(n) && !extraContested.has(n)).length
          if (deg >= 2) bridges.add(w)
        }
        if (bridges.size === 0) {
          for (const w of sub) bridges.add(w)
        }
      }
      for (const b of bridges) {
        extraContested.add(b)
        contestedSingles.add(b)
      }
      const remaining = sub.filter((w) => !extraContested.has(w))
      if (remaining.length > 0) {
        const nextSubs = extractComponents(remaining, (u) =>
          [...(observedAdj.get(u) ?? [])].filter((v) => !extraContested.has(v)),
        )
        for (const nextSub of nextSubs) resolveConflictedSubcomponent(nextSub)
      }
    }

    for (const comp of extractComponents(nonContestedVertices, combinedNeighbors)) {
      if (!componentHasConflict(comp)) {
        finalizedComponents.push(comp)
      } else {
        // First drop inferred/transitive edges inside the conflicted component and keep observed edges.
        const obsSubs = extractComponents(comp, (u) => observedAdj.get(u) ?? [])
        for (const sub of obsSubs) resolveConflictedSubcomponent(sub)
      }
    }

    const compKeyByFieldId = new Map<string, string>()
    const compMembersByKey = new Map<string, readonly string[]>()
    for (const comp of finalizedComponents) {
      const bKey = `${scopePrefix}comp:${comp[0]!}`
      compMembersByKey.set(bKey, comp)
      for (const id of comp) compKeyByFieldId.set(id, bKey)
    }

    // Assign every classified row to its finalized symmetric bucket key.
    const pairBuckets = new Map<string, { id1: string; id2: string; names: Set<string> }>()
    const populatedContestedSingles = new Set<string>()
    const recordPairBucket = (id1: string, id2: string, row: ComparedFieldRow): string => {
      const bKey = `${scopePrefix}pair:${id1}\0${id2}`
      let pb = pairBuckets.get(bKey)
      if (!pb) {
        pb = { id1, id2, names: new Set<string>() }
        pairBuckets.set(bKey, pb)
      }
      if (row.baselineFieldName) pb.names.add(row.baselineFieldName)
      if (row.targetFieldName) pb.names.add(row.targetFieldName)
      if (!row.baselineFieldName && !row.targetFieldName && row.fieldName) pb.names.add(row.fieldName)
      return bKey
    }

    // Track component occupancy and paired-fields single-endpoint attachment demand per `(doc, groupKey)`
    // symmetrically before assigning so multi-hop `extraContested` fallbacks stay order-independent.
    const occupiedCompByDocGroup = new Map<string, Set<string>>()
    const pairedAttachDemandByDocGroup = new Map<string, Map<string, number>>()
    for (const item of classified) {
      if (!item.isProducing) continue
      const dgKey = `${item.docId}\0${item.entry.groupKey}`
      let set = occupiedCompByDocGroup.get(dgKey)
      if (!set) {
        set = new Set()
        occupiedCompByDocGroup.set(dgKey, set)
      }
      if (item.atom.kind === 'field' || item.atom.kind === 'singly-contested') {
        const ck = compKeyByFieldId.get(item.atom.fieldId)
        if (ck) set.add(ck)
      } else if (item.atom.kind === 'paired-fields') {
        const ck1 = compKeyByFieldId.get(item.atom.id1)
        const ck2 = compKeyByFieldId.get(item.atom.id2)
        if (ck1 && ck1 === ck2) {
          set.add(ck1)
        } else {
          const singleCk = ck1 && !ck2 ? ck1 : ck2 && !ck1 ? ck2 : null
          if (singleCk) {
            let demand = pairedAttachDemandByDocGroup.get(dgKey)
            if (!demand) {
              demand = new Map()
              pairedAttachDemandByDocGroup.set(dgKey, demand)
            }
            demand.set(singleCk, (demand.get(singleCk) ?? 0) + 1)
          }
        }
      }
    }

    for (const item of classified) {
      const dgKey = `${item.docId}\0${item.entry.groupKey}`
      const a = item.atom
      let bKey: string
      if (a.kind === 'contested-single') {
        bKey = `${scopePrefix}contested:${a.fieldId}`
        populatedContestedSingles.add(a.fieldId)
      } else if (a.kind === 'pair') {
        bKey = recordPairBucket(a.id1, a.id2, item.entry.row)
      } else if (a.kind === 'field') {
        const ck = compKeyByFieldId.get(a.fieldId)
        if (ck) {
          bKey = ck
        } else {
          bKey = `${scopePrefix}contested:${a.fieldId}`
          populatedContestedSingles.add(a.fieldId)
        }
      } else if (a.kind === 'singly-contested') {
        const ck = compKeyByFieldId.get(a.fieldId)
        if (ck) {
          bKey = ck
        } else {
          bKey = recordPairBucket(a.id1, a.id2, item.entry.row)
        }
      } else {
        // `paired-fields`
        const ck1 = compKeyByFieldId.get(a.id1)
        const ck2 = compKeyByFieldId.get(a.id2)
        if (ck1 && ck1 === ck2) {
          bKey = ck1
        } else if (
          ck1 &&
          !ck2 &&
          !occupiedCompByDocGroup.get(dgKey)?.has(ck1) &&
          (pairedAttachDemandByDocGroup.get(dgKey)?.get(ck1) ?? 0) <= 1
        ) {
          bKey = ck1
        } else if (
          ck2 &&
          !ck1 &&
          !occupiedCompByDocGroup.get(dgKey)?.has(ck2) &&
          (pairedAttachDemandByDocGroup.get(dgKey)?.get(ck2) ?? 0) <= 1
        ) {
          bKey = ck2
        } else {
          bKey = recordPairBucket(a.id1, a.id2, item.entry.row)
        }
      }
      rowBucketKeyByEntry.set(item.entry, bKey)
    }

    // Choose deterministic presentation representatives (`fieldId`, `baselineFieldId`, `name`, `schemaChange`)
    // for every finalized symmetric bucket.
    const uniqueIn = (members: readonly string[], set: ReadonlySet<string>): string | null => {
      let found: string | null = null
      for (const id of members) {
        if (!set.has(id)) continue
        if (found !== null) return null
        found = id
      }
      return found
    }

    const specs: ColumnSpec[] = []
    for (const [bKey, members] of compMembersByKey) {
      const primaryFieldId =
        uniqueIn(members, sharedTargetCtxIds) ??
        uniqueIn(members, targetAdmIds) ??
        uniqueIn(members, targetProdIds) ??
        uniqueIn(members, sharedBaselineCtxIds) ??
        uniqueIn(members, baselineAdmIds) ??
        members[0]!
      const baselineFieldId =
        uniqueIn(members, sharedBaselineCtxIds) ??
        uniqueIn(members, baselineAdmIds) ??
        uniqueIn(members, baselineProdIds) ??
        (baseDescById.has(primaryFieldId) ? primaryFieldId : null)
      const desc = targetDescById.get(primaryFieldId) ?? baseDescById.get(primaryFieldId)
      const colName = desc?.name ?? primaryFieldId
      let orderTarget = Number.MAX_SAFE_INTEGER
      let orderBase = Number.MAX_SAFE_INTEGER
      for (const id of members) {
        const ti = targetOrderById.get(id)
        if (ti !== undefined && ti < orderTarget) orderTarget = ti
        const bi = baseOrderById.get(id)
        if (bi !== undefined && bi < orderBase) orderBase = bi
      }
      specs.push({
        bucketKey: bKey,
        fieldId: primaryFieldId,
        baselineFieldId,
        name: colName,
        displayName: fieldWords(colName),
        document: isDocScope,
        schemaChange:
          schemaDiff?.changesById.get(primaryFieldId) ??
          (baselineFieldId ? schemaDiff?.changesById.get(baselineFieldId) : undefined) ??
          null,
        orderTarget,
        orderBase,
      })
    }

    for (const u of [...contestedSingles].sort()) {
      if (!populatedContestedSingles.has(u) && !baseDescById.has(u) && !targetDescById.has(u)) continue
      const bKey = `${scopePrefix}contested:${u}`
      const desc = targetDescById.get(u) ?? baseDescById.get(u)
      const colName = desc?.name ?? u
      specs.push({
        bucketKey: bKey,
        fieldId: u,
        baselineFieldId: baseDescById.has(u) ? u : null,
        name: colName,
        displayName: fieldWords(colName),
        document: isDocScope,
        schemaChange: schemaDiff?.changesById.get(u) ?? null,
        orderTarget: targetOrderById.get(u) ?? Number.MAX_SAFE_INTEGER,
        orderBase: baseOrderById.get(u) ?? Number.MAX_SAFE_INTEGER,
      })
    }

    for (const [bKey, pb] of [...pairBuckets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const pairFieldId = contestedPairCanonicalId(pb.id1, pb.id2)
      const sortedNames = [...pb.names].sort()
      const pairName = sortedNames.length > 0 ? sortedNames.join(' / ') : pairFieldId
      const t1 = targetOrderById.get(pb.id1) ?? Number.MAX_SAFE_INTEGER
      const t2 = targetOrderById.get(pb.id2) ?? Number.MAX_SAFE_INTEGER
      const b1 = baseOrderById.get(pb.id1) ?? Number.MAX_SAFE_INTEGER
      const b2 = baseOrderById.get(pb.id2) ?? Number.MAX_SAFE_INTEGER
      specs.push({
        bucketKey: bKey,
        fieldId: pairFieldId,
        baselineFieldId: null,
        name: pairName,
        displayName: fieldWords(pairName),
        document: isDocScope,
        schemaChange: null,
        orderTarget: Math.min(t1, t2),
        orderBase: Math.min(b1, b2),
      })
    }

    specs.sort(
      (a, b) =>
        a.orderTarget - b.orderTarget ||
        a.orderBase - b.orderBase ||
        a.fieldId.localeCompare(b.fieldId),
    )
    return specs
  }

  const docSpecs = isCatalogBatch ? buildScopeColumnSpecs(true, baseDoc, targetDoc) : []
  const recSpecs = buildScopeColumnSpecs(false, baseRec, targetRec)

  const docFieldIds = new Set(docSpecs.map((s) => s.fieldId))
  const recFieldIds = new Set(recSpecs.map((s) => s.fieldId))
  const collidingFieldIds = new Set<string>()
  for (const id of docFieldIds) {
    if (recFieldIds.has(id)) collidingFieldIds.add(id)
  }

  // R27-7: Allocate collision-free column keys across every document and record column so a
  // generated `rec:X` / `doc:X` key can never collide with an imported raw field ID named `rec:X`.
  const rawAllFieldIds = new Set<string>([...docFieldIds, ...recFieldIds])
  const usedColumnKeys = new Set<string>()
  const allocateColumnKey = (fieldId: string, document: boolean): string => {
    if (!collidingFieldIds.has(fieldId) && !usedColumnKeys.has(fieldId)) {
      usedColumnKeys.add(fieldId)
      return fieldId
    }
    const scoped = `${document ? 'doc' : 'rec'}:${fieldId}`
    if (!usedColumnKeys.has(scoped) && !rawAllFieldIds.has(scoped)) {
      usedColumnKeys.add(scoped)
      return scoped
    }
    let suffix = 1
    while (true) {
      const candidate = `${document ? 'doc' : 'rec'}::${fieldId}${suffix === 1 ? '' : `#${suffix}`}`
      if (!usedColumnKeys.has(candidate) && !rawAllFieldIds.has(candidate)) {
        usedColumnKeys.add(candidate)
        return candidate
      }
      suffix += 1
    }
  }

  const colKeyByBucketKey = new Map<string, string>()
  const columns: BatchCompareColumn[] = [...docSpecs, ...recSpecs].map((spec) => {
    const key = allocateColumnKey(spec.fieldId, spec.document)
    colKeyByBucketKey.set(spec.bucketKey, key)
    return {
      key,
      fieldId: spec.fieldId,
      baselineFieldId: spec.baselineFieldId,
      name: spec.name,
      displayName: spec.displayName,
      document: spec.document,
      schemaChange: spec.schemaChange,
    }
  })

  // Pass 2: populate cells for every document from the finalized symmetric column partition.
  const rows: BatchCompareDocumentRow[] = preparedDocs.map((doc) => {
    const cells = new Map<string, BatchCompareCell>()
    let changedCount = 0
    let unknownRelationCount = 0

    if (doc.alignment === 'shared') {
      const byColAndGroup = new Map<string, Map<string, ComparedFieldRow[]>>()
      for (const entry of doc.rawRows) {
        const bKey = rowBucketKeyByEntry.get(entry)
        const key = bKey ? colKeyByBucketKey.get(bKey) : undefined
        if (!key) continue
        let byGroup = byColAndGroup.get(key)
        if (!byGroup) {
          byGroup = new Map()
          byColAndGroup.set(key, byGroup)
        }
        const list = byGroup.get(entry.groupKey) ?? []
        list.push(entry.row)
        byGroup.set(entry.groupKey, list)
      }
      for (const column of columns) {
        const colKey = batchColumnKey(column)
        const byGroup = byColAndGroup.get(colKey)
        if (!byGroup) continue
        const fieldRows: ComparedFieldRow[] = []
        for (const groupRows of byGroup.values()) {
          // R29-2: If one record group contains an opposite-side non-producing `unreadable` placeholder
          // and its mapped unilateral producer, collapse them into one `unreadable` row retaining the
          // producer's provenance so the record is never double-counted or turned into a false change.
          if (groupRows.length === 2) {
            const [first, second] = groupRows as [ComparedFieldRow, ComparedFieldRow]
            const isPlaceholder = (r: ComparedFieldRow) =>
              r.status === 'unreadable' && !isProducingValue(r.baseline.value) && !isProducingValue(r.target.value)
            const placeholder = isPlaceholder(first) ? first : isPlaceholder(second) ? second : null
            const producer = placeholder === first ? second : placeholder === second ? first : null
            if (
              placeholder &&
              producer &&
              producer.producerComparison.kind === 'unilateral' &&
              ((placeholder.baseline.value && !placeholder.target.value && !producer.baseline.value && producer.target.value) ||
                (!placeholder.baseline.value && placeholder.target.value && producer.baseline.value && !producer.target.value))
            ) {
              fieldRows.push({
                ...producer,
                status: 'unreadable',
                baseline: placeholder.baseline.value ? placeholder.baseline : producer.baseline,
                target: placeholder.target.value ? placeholder.target : producer.target,
              })
              continue
            }
          }
          fieldRows.push(...groupRows)
        }
        if (fieldRows.length > 0) {
          cells.set(colKey, summarizeCatalogFieldCells(column.fieldId, fieldRows))
        }
      }
      changedCount = [...cells.values()].filter((c) => c.status !== 'unchanged' && c.status !== 'unreadable').length
      // R4-9, R5-4 & R25-5: Count unavailable-relation cells once per finalized aggregated cell from
      // actual unknown relations; only fall back to `mixed && unresolvedMetadata` for legacy cells
      // where `hasUnknownRelation` is absent (`undefined`), keeping metadata verification independent.
      unknownRelationCount = [...cells.values()].filter(
        (c) =>
          Boolean(c.hasUnknownRelation) ||
          c.templateRelation === 'unknown' ||
          c.fieldRelation === 'unknown' ||
          (c.hasUnknownRelation === undefined &&
            (c.templateRelation === 'mixed' || c.fieldRelation === 'mixed') &&
            Boolean(c.unresolvedMetadata)),
      ).length
    }

    return {
      sourceDocumentId: doc.sourceDocumentId,
      name: documentName(doc.sourceDocumentId),
      alignment: doc.alignment,
      ...(doc.unavailableReason ? { unavailableReason: doc.unavailableReason } : {}),
      baselineMember: doc.baseMember,
      targetMember: doc.targetMember,
      baselineSnapshotVersion: doc.basePage?.snapshotVersion ?? null,
      baselineFeedbackVersion: doc.basePage?.feedbackVersion ?? null,
      targetSnapshotVersion: doc.targetPage?.snapshotVersion ?? null,
      targetFeedbackVersion: doc.targetPage?.feedbackVersion ?? null,
      baselineProducingRevisionIds: doc.baselineProducingRevisionIds,
      targetProducingRevisionIds: doc.targetProducingRevisionIds,
      unresolvedRevisionIds: doc.unresolvedRevisionIds,
      definitionOnlyDiffCount: doc.definitionOnlyDiffCount,
      unknownRelationCount,
      diff: doc.diff,
      cells,
      changedCount,
      missingBaseline: doc.missingBaseline,
      missingTarget: doc.missingTarget,
      recordsBaseline: doc.recordsBaseline,
      recordsTarget: doc.recordsTarget,
    }
  })

  // R14-4: Symmetrically prune empty schema-only columns whose field ID is already represented as
  // a producing field inside another populated column (e.g. a contested schema-only ID absorbed
  // into non-contested paired columns), while preserving genuinely unilateral/empty schema columns.
  const populatedColKeys = new Set<string>()
  const representedScopedIds = new Set<string>()
  for (const row of rows) {
    if (row.alignment !== 'shared') continue
    for (const col of columns) {
      const colKey = batchColumnKey(col)
      const cell = row.cells.get(colKey)
      if (!cell) continue
      populatedColKeys.add(colKey)
      const prefix = col.document ? 'doc:' : 'rec:'
      for (const bId of cell.baselineFieldIds ?? []) representedScopedIds.add(`${prefix}${bId}`)
      for (const tId of cell.targetFieldIds ?? []) representedScopedIds.add(`${prefix}${tId}`)
    }
  }
  const finalColumns = columns.filter((col) => {
    const colKey = batchColumnKey(col)
    if (populatedColKeys.has(colKey)) return true
    const prefix = col.document ? 'doc:' : 'rec:'
    const baseRepresented = col.baselineFieldId
      ? representedScopedIds.has(`${prefix}${col.baselineFieldId}`)
      : false
    const fieldRepresented = representedScopedIds.has(`${prefix}${col.fieldId}`)
    return !baseRepresented && !fieldRepresented
  })

  // Sort shared documents first (most changes first), then unavailable and unmatched documents.
  const rank = { shared: 0, unavailable: 1, 'only-in-target': 2, 'only-in-baseline': 3 }
  rows.sort((a, b) => rank[a.alignment] - rank[b.alignment] || b.changedCount - a.changedCount || a.name.localeCompare(b.name))

  // R29-3: Transport observed field-ID coexistence groups for unresolved revisions whose complete
  // definitions are absent from `revisions` and `fallbackDefinitions` so DTO hydration reproduces
  // the exact same coexistence exclusions as server-side `diffBatchExtractions`.
  const collectIdsFromNodes = (nodes: readonly SchemaDefinitionLike['schemaNodes'][number][] | undefined, out: Set<string>) => {
    if (!nodes) return
    for (const n of nodes) {
      if (n.id) out.add(n.id)
      if (n.children) collectIdsFromNodes(n.children, out)
    }
  }
  const observedCoexistenceGroups: string[][] = []
  for (const revId of [...batchObservedNodesByRev.keys()].sort()) {
    if (participatingDefsById.has(revId)) continue
    const ids = new Set<string>()
    collectIdsFromNodes(batchObservedNodesByRev.get(revId), ids)
    if (ids.size >= 2) observedCoexistenceGroups.push([...ids].sort())
  }

  const participatingRevisionsById = new Map<string, SchemaRevision>()
  for (const [id, rev] of mergedRevisions) {
    if (participatingDefsById.has(id)) participatingRevisionsById.set(id, rev)
  }

  return {
    schemaDiff,
    revisionsById: participatingRevisionsById,
    ...(fallbackDefinitionsByRevisionId.size > 0 ? { fallbackDefinitionsByRevisionId } : {}),
    ...(observedCoexistenceGroups.length > 0 ? { observedCoexistenceGroups } : {}),
    revisionPairDiffs: [...pairDiffByKey.values()],
    producingRevisions: {
      baseline: [...sharedBaselineProducing],
      target: [...sharedTargetProducing],
    },
    unresolvedRevisionIds: [...allUnresolvedRevisions],
    columns: finalColumns,
    rows,
    stats: summarizeBatchCompareRows(rows),
  }
}
