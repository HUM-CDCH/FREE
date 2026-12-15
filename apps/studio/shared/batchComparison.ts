import type { DurablePage } from 'extraction/durable-types'
import type { BatchExtraction, BatchExtractionMember } from './batchExtraction.contract.js'
import { diffSchemaRevisions, type SchemaRevisionDiff, type SchemaRevisionFieldChange } from './schemaChanges.js'
import type { SchemaRevision } from './schemaRevision.contract.js'
import {
  alignTopLevelFieldSlots,
  diffExtractionResults,
  type ComparedCompositeEntry,
  type ComparedFieldRow,
  type ComparisonBasis,
  type ExtractionResultDiff,
  type FieldDescriptor,
  type ValueDiffStatus,
} from './extractionResultDiff.js'
import { fieldWords } from './compareValueHelpers.js'

export type BatchCompareColumn = {
  fieldId: string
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
  totalRecords: number
  compositeEntries: readonly ComparedCompositeEntry[] | null
}

export type BatchCompareDocumentRow = {
  sourceDocumentId: string
  name: string
  alignment: 'shared' | 'unavailable' | 'only-in-baseline' | 'only-in-target'
  unavailableReason?: string
  baselineMember: BatchExtractionMember | null
  targetMember: BatchExtractionMember | null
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
}

export type BatchComparisonResult = {
  schemaDiff: SchemaRevisionDiff | null
  columns: BatchCompareColumn[]
  rows: BatchCompareDocumentRow[]
  stats: BatchCompareStats
}

/** Compare uses available result cuts. Failed runs remain reviewable outside Compare. */
export function canCompareBatchMember(member: Pick<BatchExtractionMember, 'reviewable' | 'executionStatus'>): boolean {
  return member.reviewable && member.executionStatus !== 'FAILED'
}

export function defaultBatchComparePair(
  batches: readonly BatchExtraction[],
  preferredTargetId?: string | null,
): { baseline: BatchExtraction | null; target: BatchExtraction | null } {
  const newestFirst = [...batches].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.batchExtractionId.localeCompare(a.batchExtractionId),
  )
  const eligible = newestFirst.filter((batch) => batch.executionStatus !== 'FAILED' && batch.members.some(canCompareBatchMember))
  const candidates = eligible.length > 0 ? eligible : newestFirst
  const target = candidates.find((batch) => batch.batchExtractionId === preferredTargetId) ?? candidates[0] ?? null
  const isOther = (batch: BatchExtraction) => batch.batchExtractionId !== target?.batchExtractionId
  const baseline = candidates.find(isOther) ?? newestFirst.find(isOther) ?? target
  return { baseline, target }
}

function summarizeCatalogFieldCells(
  fieldId: string,
  rows: readonly ComparedFieldRow[],
): BatchCompareCell {
  const changed = rows.filter((row) => row.status !== 'unchanged')
  if (rows.length === 1) {
    const only = rows[0]!
    return {
      fieldId,
      status: only.status,
      baselineSummary: only.baseline.activeText,
      targetSummary: only.target.activeText,
      changedRecords: changed.length,
      totalRecords: 1,
      compositeEntries: only.compositeEntries,
    }
  }
  const firstChanged = changed[0] ?? rows[0]!
  const baselineFilled = rows.filter((r) => r.baseline.present).length
  const targetFilled = rows.filter((r) => r.target.present).length
  const status: ValueDiffStatus =
    changed.length === 0
      ? 'unchanged'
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
    totalRecords: rows.length,
    compositeEntries: changed.length === 1 ? firstChanged.compositeEntries : null,
  }
}

export function summarizeBatchCompareRows(rows: readonly BatchCompareDocumentRow[]): BatchCompareStats {
  const shared = rows.filter((row) => row.alignment === 'shared')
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
  }
}

function unavailableSharedCut(
  earlier: BatchExtractionMember,
  later: BatchExtractionMember,
  earlierPage: DurablePage | null,
  laterPage: DurablePage | null,
): string | undefined {
  const earlierFailed = earlier.executionStatus === 'FAILED' || earlierPage?.status === 'FAILED'
  const laterFailed = later.executionStatus === 'FAILED' || laterPage?.status === 'FAILED'
  if (earlierFailed && laterFailed) return 'Both extractions failed.'
  if (earlierFailed) return 'Earlier extraction failed.'
  if (laterFailed) return 'Later extraction failed.'
  if (!earlier.reviewable || !later.reviewable || !earlierPage?.snapshotVersion || !laterPage?.snapshotVersion) {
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
  basis?: ComparisonBasis
  documentName: (sourceDocumentId: string) => string
}): BatchComparisonResult {
  const {
    baseline,
    target,
    baselinePages,
    targetPages,
    baselineSchema,
    targetSchema,
    basis = 'model',
    documentName,
  } = options

  const schemaDiff = baselineSchema && targetSchema ? diffSchemaRevisions(baselineSchema, targetSchema) : null

  // Align fields across baseline and target (document fields first, matching BatchReviewGrid) with positional interleaving.
  const collectBatchDescriptors = (
    schema: SchemaRevision | null,
    pages: ReadonlyMap<string, DurablePage>,
    documentOnly: boolean,
  ): FieldDescriptor[] => {
    const seen = new Set<string>()
    const list: FieldDescriptor[] = []
    const add = (id: string, name: string, document: boolean) => {
      if (document !== documentOnly || seen.has(id)) return
      seen.add(id)
      list.push({ id, name, document })
    }
    for (const node of schema?.schemaNodes ?? []) add(node.id, node.name, Boolean(node.valueSource))
    for (const page of pages.values()) {
      for (const value of page.values) add(value.fieldId, value.node.name, Boolean(value.node.valueSource))
    }
    return list
  }

  const baseDoc = collectBatchDescriptors(baselineSchema, baselinePages, true)
  const targetDoc = collectBatchDescriptors(targetSchema, targetPages, true)
  const baseRec = collectBatchDescriptors(baselineSchema, baselinePages, false)
  const targetRec = collectBatchDescriptors(targetSchema, targetPages, false)

  const descriptorById = new Map<string, FieldDescriptor>()
  for (const desc of [...baseDoc, ...baseRec, ...targetDoc, ...targetRec]) {
    descriptorById.set(desc.id, desc)
  }

  const slots = [
    ...alignTopLevelFieldSlots({ baseline: baseDoc, target: targetDoc, schemaDiff }),
    ...alignTopLevelFieldSlots({ baseline: baseRec, target: targetRec, schemaDiff }),
  ]

  const columns: BatchCompareColumn[] = slots.map((slot) => {
    const desc =
      (slot.targetFieldId ? descriptorById.get(slot.targetFieldId) : undefined) ??
      (slot.baselineFieldId ? descriptorById.get(slot.baselineFieldId) : undefined)!
    return {
      fieldId: slot.fieldId,
      name: desc.name,
      displayName: fieldWords(desc.name),
      document: desc.document,
      schemaChange:
        schemaDiff?.changesById.get(slot.fieldId) ??
        (slot.baselineFieldId ? schemaDiff?.changesById.get(slot.baselineFieldId) : undefined) ??
        null,
    }
  })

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

  const rows: BatchCompareDocumentRow[] = orderedDocIds.map((sourceDocumentId) => {
    const baseMember = baselineByDoc.get(sourceDocumentId) ?? null
    const targetMember = targetByDoc.get(sourceDocumentId) ?? null
    const basePage = baseMember ? baselinePages.get(baseMember.extractionId) ?? null : null
    const targetPage = targetMember ? targetPages.get(targetMember.extractionId) ?? null : null
    const unavailableReason = baseMember && targetMember
      ? unavailableSharedCut(baseMember, targetMember, basePage, targetPage)
      : undefined
    const alignment: BatchCompareDocumentRow['alignment'] =
      baseMember && targetMember
        ? unavailableReason ? 'unavailable' : 'shared'
        : baseMember ? 'only-in-baseline' : 'only-in-target'

    const cells = new Map<string, BatchCompareCell>()
    let diff: ExtractionResultDiff | null = null
    let changedCount = 0
    let recordsBaseline = 0
    let recordsTarget = 0

    if (alignment === 'shared' && baseMember && targetMember && basePage && targetPage) {
      const strategy = target.strategy === 'CATALOG' || baseline.strategy === 'CATALOG' ? 'CATALOG' : 'ARTICLE'
      diff = diffExtractionResults({
        baselinePage: basePage,
        targetPage,
        baselineSchema,
        targetSchema,
        strategy,
        basis,
        sameSourceGeneration:
          baseMember.sourceRepresentationRevisionId === targetMember.sourceRepresentationRevisionId,
      })
      recordsBaseline = diff.stats.recordsBaseline
      recordsTarget = diff.stats.recordsTarget
      const byField = new Map<string, ComparedFieldRow[]>()
      for (const row of [...diff.documentRows, ...diff.records.flatMap((r) => r.rows)]) {
        const list = byField.get(row.fieldId) ?? []
        list.push(row)
        byField.set(row.fieldId, list)
      }
      for (const column of columns) {
        const fieldRows = byField.get(column.fieldId) ?? []
        if (fieldRows.length > 0) {
          cells.set(column.fieldId, summarizeCatalogFieldCells(column.fieldId, fieldRows))
        }
      }
      changedCount = [...cells.values()].filter((c) => c.status !== 'unchanged').length
    }

    return {
      sourceDocumentId,
      name: documentName(sourceDocumentId),
      alignment,
      ...(unavailableReason ? { unavailableReason } : {}),
      baselineMember: baseMember,
      targetMember: targetMember,
      diff,
      cells,
      changedCount,
      missingBaseline: diff ? (baseMember?.missingCount ?? 0) : 0,
      missingTarget: diff ? (targetMember?.missingCount ?? 0) : 0,
      recordsBaseline,
      recordsTarget,
    }
  })

  // Sort shared documents first (most changes first), then unavailable and unmatched documents.
  const rank = { shared: 0, unavailable: 1, 'only-in-target': 2, 'only-in-baseline': 3 }
  rows.sort((a, b) => rank[a.alignment] - rank[b.alignment] || b.changedCount - a.changedCount || a.name.localeCompare(b.name))

  return { schemaDiff, columns, rows, stats: summarizeBatchCompareRows(rows) }
}
