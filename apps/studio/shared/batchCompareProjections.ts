import type { DurablePage } from 'extraction/durable-types'
import {
  batchCompareProjectionsResponseSchema,
  type ComparisonBasisDto,
} from './batchCompare.contract.js'
import { canCompareBatchMember, diffBatchExtractions } from './batchComparison.js'
import type { BatchExtraction } from './batchExtraction.contract.js'
import type { SchemaRevision } from './schemaRevision.contract.js'

/** Only aligned, reviewable pairs can contribute a cut to the comparison. */
export function comparisonExtractionIds(baseline: BatchExtraction, target: BatchExtraction): string[] {
  const baselineMemberByDoc = new Map(
    baseline.members.map((member) => [member.sourceDocumentId, member]),
  )
  const extractionIds: string[] = []
  for (const targetMember of target.members) {
    const baseMember = baselineMemberByDoc.get(targetMember.sourceDocumentId)
    if (!baseMember) continue
    if (!canCompareBatchMember(baseMember) || !canCompareBatchMember(targetMember)) continue
    extractionIds.push(baseMember.extractionId)
    if (targetMember.extractionId !== baseMember.extractionId) {
      extractionIds.push(targetMember.extractionId)
    }
  }
  return extractionIds
}

/** Both bases must be derived from the same authorized pages, schema revisions and instant. */
export function batchCompareProjections({
  baseline, target, pagesMap, baselineSchema, targetSchema, docNames,
}: {
  baseline: BatchExtraction
  target: BatchExtraction
  pagesMap: ReadonlyMap<string, DurablePage>
  baselineSchema: SchemaRevision | null
  targetSchema: SchemaRevision | null
  docNames: ReadonlyMap<string, string>
}) {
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
      columns: comparison.columns.map((column) => ({
        fieldId: column.fieldId,
        name: column.name,
        displayName: column.displayName,
        document: column.document,
        schemaChangeKind: column.schemaChange?.kind ?? null,
      })),
      rows: comparison.rows.map((row) => {
        const basePage = row.baselineMember
          ? pagesMap.get(row.baselineMember.extractionId) ?? null
          : null
        const targetPage = row.targetMember
          ? pagesMap.get(row.targetMember.extractionId) ?? null
          : null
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
