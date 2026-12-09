import type { DurablePage } from 'extraction/durable-types'
import type { BatchExtraction, BatchExtractionMember } from '../shared/batchExtraction.contract'
import { diffSchemaRevisions, type SchemaRevisionDiff, type SchemaRevisionFieldChange } from '../shared/schemaChanges'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import {
  alignTopLevelFieldSlots,
  diffExtractionResults,
  type ComparedFieldRow,
  type ComparisonBasis,
  type ExtractionResultDiff,
  type FieldDescriptor,
  type ValueDiffStatus,
} from './extractionResultDiff'
import { fieldWords } from './reviewVocabulary'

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
}

export type BatchCompareDocumentRow = {
  sourceDocumentId: string
  name: string
  alignment: 'shared' | 'only-in-baseline' | 'only-in-target'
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
    const alignment: BatchCompareDocumentRow['alignment'] =
      baseMember && targetMember ? 'shared' : baseMember ? 'only-in-baseline' : 'only-in-target'
    const basePage = baseMember ? baselinePages.get(baseMember.extractionId) ?? null : null
    const targetPage = targetMember ? targetPages.get(targetMember.extractionId) ?? null : null

    const cells = new Map<string, BatchCompareCell>()
    let diff: ExtractionResultDiff | null = null
    let changedCount = 0
    let recordsBaseline = 0
    let recordsTarget = 0

    if (alignment === 'shared' && basePage && targetPage) {
      const strategy = target.strategy === 'CATALOG' || baseline.strategy === 'CATALOG' ? 'CATALOG' : 'ARTICLE'
      diff = diffExtractionResults({
        baselinePage: basePage,
        targetPage,
        baselineSchema,
        targetSchema,
        strategy,
        basis,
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
      baselineMember: baseMember,
      targetMember: targetMember,
      diff,
      cells,
      changedCount,
      missingBaseline: baseMember?.missingCount ?? 0,
      missingTarget: targetMember?.missingCount ?? 0,
      recordsBaseline,
      recordsTarget,
    }
  })

  // Sort shared documents first (most changes first), then unmatched documents.
  rows.sort((a, b) => {
    const rank = (r: BatchCompareDocumentRow) => (r.alignment === 'shared' ? 0 : r.alignment === 'only-in-target' ? 1 : 2)
    return rank(a) - rank(b) || b.changedCount - a.changedCount || a.name.localeCompare(b.name)
  })

  const shared = rows.filter((r) => r.alignment === 'shared')
  const stats: BatchCompareStats = {
    sharedDocs: shared.length,
    onlyBaselineDocs: rows.filter((r) => r.alignment === 'only-in-baseline').length,
    onlyTargetDocs: rows.filter((r) => r.alignment === 'only-in-target').length,
    changedDocs: shared.filter((r) => r.changedCount > 0).length,
    changedValues: shared.reduce((sum, r) => sum + r.changedCount, 0),
    missingBaseline: shared.reduce((sum, r) => sum + r.missingBaseline, 0),
    missingTarget: shared.reduce((sum, r) => sum + r.missingTarget, 0),
    recordsBaseline: shared.reduce((sum, r) => sum + r.recordsBaseline, 0),
    recordsTarget: shared.reduce((sum, r) => sum + r.recordsTarget, 0),
  }

  return { schemaDiff, columns, rows, stats }
}
