import type { DurablePage } from 'extraction/durable-types'
import {
  batchCompareProjectionsResponseSchema,
  type ComparisonBasisDto,
  type FallbackSchemaDefinitionDto,
} from './batchCompare.contract.js'
import {
  batchColumnKey,
  canCompareBatchMember,
  diffBatchExtractions,
  splitPagesByBatchSide,
} from './batchComparison.js'
import type { BatchExtraction } from './batchExtraction.contract.js'
import type { SchemaDefinitionLike } from './extractionResultDiff.js'
import type { SchemaRevision } from './schemaRevision.contract.js'

/** Only aligned, comparable pairs can contribute a cut to the comparison. */
export function comparisonExtractionIds(baseline: BatchExtraction, target: BatchExtraction): string[] {
  const baselineMemberByDoc = new Map(
    baseline.members.map((member) => [member.sourceDocumentId, member]),
  )
  const extractionIds: string[] = []
  for (const targetMember of target.members) {
    const baseMember = baselineMemberByDoc.get(targetMember.sourceDocumentId)
    if (!baseMember) continue
    if (!canCompareBatchMember(baseMember, baseline.strategy) || !canCompareBatchMember(targetMember, target.strategy)) {
      continue
    }
    extractionIds.push(baseMember.extractionId)
    if (targetMember.extractionId !== baseMember.extractionId) {
      extractionIds.push(targetMember.extractionId)
    }
  }
  return extractionIds
}

/** Both bases must be derived from the same authorized pages, schema revisions and instant. */
export function batchCompareProjections({
  baseline,
  target,
  pagesMap,
  baselineSchema,
  targetSchema,
  revisionsById,
  fallbackSchemaTreesBySelectionId,
  docNames,
}: {
  baseline: BatchExtraction
  target: BatchExtraction
  pagesMap: ReadonlyMap<string, DurablePage>
  baselineSchema: SchemaRevision | null
  targetSchema: SchemaRevision | null
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
  fallbackSchemaTreesBySelectionId?: ReadonlyMap<string, SchemaDefinitionLike> | null
  docNames: ReadonlyMap<string, string>
}) {
  const documentName = (sourceDocumentId: string) => docNames.get(sourceDocumentId) ?? sourceDocumentId
  const { baselinePages, targetPages } = splitPagesByBatchSide(baseline, target, pagesMap)

  const inputs = {
    baseline,
    target,
    baselinePages,
    targetPages,
    baselineSchema,
    targetSchema,
    revisionsById,
    fallbackSchemaTreesBySelectionId,
    documentName,
  }
  const generatedAt = new Date().toISOString()
  const project = (basis: ComparisonBasisDto) => {
    const comparison = diffBatchExtractions({ ...inputs, basis })
    const revisionsRecord: Record<string, SchemaRevision> = {}
    if (comparison.revisionsById) {
      for (const [id, rev] of comparison.revisionsById) revisionsRecord[id] = rev
    }
    const fallbackDefinitionsRecord: Record<string, FallbackSchemaDefinitionDto> = {}
    if (comparison.fallbackDefinitionsByRevisionId) {
      for (const [id, def] of comparison.fallbackDefinitionsByRevisionId) {
        fallbackDefinitionsRecord[id] = {
          recordDescription: def.recordDescription,
          ...(def.recordScope !== undefined ? { recordScope: def.recordScope } : {}),
          schemaNodes: def.schemaNodes,
        }
      }
    }
    return {
      baselineBatchId: baseline.batchExtractionId,
      targetBatchId: target.batchExtractionId,
      basis,
      baselineSchema,
      targetSchema,
      revisions: revisionsRecord,
      ...(Object.keys(fallbackDefinitionsRecord).length > 0
        ? { fallbackDefinitions: fallbackDefinitionsRecord }
        : {}),
      ...(comparison.observedCoexistenceGroups && comparison.observedCoexistenceGroups.length > 0
        ? { observedCoexistenceGroups: comparison.observedCoexistenceGroups.map((g) => [...g]) }
        : {}),
      revisionPairs: (comparison.revisionPairDiffs ?? []).map((entry) => ({
        baselineRevisionId: entry.baselineRevisionId,
        targetRevisionId: entry.targetRevisionId,
      })),
      producingRevisions: {
        baseline: [...(comparison.producingRevisions?.baseline ?? [])],
        target: [...(comparison.producingRevisions?.target ?? [])],
      },
      unresolvedRevisionIds: [...(comparison.unresolvedRevisionIds ?? [])],
      columns: comparison.columns.map((column) => ({
        key: batchColumnKey(column),
        fieldId: column.fieldId,
        baselineFieldId: column.baselineFieldId ?? null,
        name: column.name,
        displayName: column.displayName,
        document: column.document,
        schemaChangeKind: column.schemaChange?.kind ?? null,
      })),
      rows: comparison.rows.map((row) => ({
        sourceDocumentId: row.sourceDocumentId,
        name: row.name,
        alignment: row.alignment,
        ...(row.unavailableReason ? { unavailableReason: row.unavailableReason } : {}),
        baselineExtractionId: row.baselineMember?.extractionId ?? null,
        targetExtractionId: row.targetMember?.extractionId ?? null,
        baselineSnapshotVersion: row.baselineSnapshotVersion ?? null,
        baselineFeedbackVersion: row.baselineFeedbackVersion ?? null,
        targetSnapshotVersion: row.targetSnapshotVersion ?? null,
        targetFeedbackVersion: row.targetFeedbackVersion ?? null,
        cells: Object.fromEntries(
          [...row.cells.entries()].map(([colKey, cell]) => [
            colKey,
            {
              fieldId: cell.fieldId,
              status: cell.status,
              baselineSummary: cell.baselineSummary,
              targetSummary: cell.targetSummary,
              changedRecords: cell.changedRecords,
              unreadableRecords:
                cell.unreadableRecords ?? (cell.status === 'unreadable' ? cell.totalRecords : 0),
              totalRecords: cell.totalRecords,
              compositeEntries: cell.compositeEntries ? [...cell.compositeEntries] : null,
              baselineFieldIds: [...(cell.baselineFieldIds ?? [])],
              targetFieldIds: [...(cell.targetFieldIds ?? [])],
              baselineFieldNames: [...(cell.baselineFieldNames ?? [])],
              targetFieldNames: [...(cell.targetFieldNames ?? [])],
              baselineRevisionIds: [...(cell.baselineRevisionIds ?? [])],
              targetRevisionIds: [...(cell.targetRevisionIds ?? [])],
              revisionPairs: (cell.revisionPairs ?? []).map((pair) => ({
                baselineRevisionId: pair.baselineRevisionId,
                targetRevisionId: pair.targetRevisionId,
                ...(pair.baselineFieldIds ? { baselineFieldIds: [...pair.baselineFieldIds] } : {}),
                ...(pair.targetFieldIds ? { targetFieldIds: [...pair.targetFieldIds] } : {}),
                ...(pair.hasBaselineProducer !== undefined
                  ? { hasBaselineProducer: pair.hasBaselineProducer }
                  : {}),
                ...(pair.hasTargetProducer !== undefined
                  ? { hasTargetProducer: pair.hasTargetProducer }
                  : {}),
                ...(pair.bridgedMissingValue ? { bridgedMissingValue: true } : {}),
              })),
              templateRelation: cell.templateRelation ?? null,
              fieldRelation: cell.fieldRelation ?? null,
              hasUnknownRelation: Boolean(cell.hasUnknownRelation),
              unresolvedMetadata: Boolean(cell.unresolvedMetadata),
              pairedRecords: cell.pairedRecords ?? 0,
              unilateralRecords: cell.unilateralRecords ?? 0,
            },
          ]),
        ),
        changedCount: row.changedCount,
        missingBaseline: row.missingBaseline,
        missingTarget: row.missingTarget,
        recordsBaseline: row.recordsBaseline,
        recordsTarget: row.recordsTarget,
        baselineProducingRevisionIds: [...(row.baselineProducingRevisionIds ?? [])],
        targetProducingRevisionIds: [...(row.targetProducingRevisionIds ?? [])],
        unresolvedRevisionIds: [...(row.unresolvedRevisionIds ?? [])],
        definitionOnlyDiffCount: row.definitionOnlyDiffCount ?? 0,
        unknownRelationCount: row.unknownRelationCount ?? 0,
      })),
      stats: comparison.stats,
      generatedAt,
    }
  }

  return batchCompareProjectionsResponseSchema.parse({
    model: project('model'),
    reviewed: project('reviewed'),
  })
}
