import type { DurablePage, ResultSchemaRevision } from 'extraction/durable-types'
import { stableJson } from 'extraction/stable-json'
import type { SchemaNode } from 'extraction/schema'
import { reviewDraft, reviewRevision } from './durableReviewMachine'
import { reviewState } from './durableRailModel'

/** One saved value of a member's latest results, as the durable reader returns it. */
export type GridValue = DurablePage['values'][number]
export type GridAction = 'APPROVED' | 'EDITED' | 'REJECTED' | 'PENDING'

/** One top-level field across the batch. A document field (`valueSource`) holds one value per document, shown once
 *  across its records. */
export type GridColumn = { key: string; fieldId: string; name: string; document: boolean }

/** One record of one member: its values by field. */
export type GridRecord = { key: string; index: number; values: ReadonlyMap<string, GridValue> }

/** A member's latest results laid out for the grid: its document values and its records in reading order. */
export type GridLayout = { document: ReadonlyMap<string, GridValue>; records: GridRecord[] }

/** The same field ID can be renamed, retyped or moved to document scope by Change inputs.
 * Group unchanged definitions across revisions, but never decide a value under another header. */
export const gridFieldKey = (value: GridValue) => stableJson([value.fieldId, value.node])

/** Use the pinned template for ordering and each saved definition for display. */
export function gridColumns(pages: Iterable<DurablePage>, schemaNodes: readonly SchemaNode[]): GridColumn[] {
  const columns = new Map<string, GridColumn>()
  const variants = new Map<string, string[]>()
  const revisions = new Map<string, Map<string, ResultSchemaRevision>>()
  const families = new Map<string, Set<string>>()
  for (const page of pages) {
    const inputs = new Map((page.schemaRevisions ?? []).map(r => [r.schemaRevisionId, r]))
    for (const value of page.values) {
      const key = gridFieldKey(value)
      const name = value.node.name
      if (!columns.has(key)) {
        columns.set(key, { key, fieldId: value.fieldId, name, document: Boolean(value.node.valueSource) })
        if (!variants.has(name)) variants.set(name, [])
        variants.get(name)!.push(key)
        revisions.set(key, new Map())
        if (!families.has(name)) families.set(name, new Set())
      }
      const input = inputs.get(value.schemaRevisionId)
      if (input) {
        revisions.get(key)!.set(input.schemaRevisionId, input)
        families.get(name)!.add(input.extractionSchemaId)
      }
    }
  }
  const ids = new Map(schemaNodes.map((node, i) => [node.id, i]))
  const names = new Map(schemaNodes.map((node, i) => [node.name, i]))
  const usedNames = new Set(variants.keys())
  const rank = (column: GridColumn) => ids.get(column.fieldId) ?? names.get(column.name) ?? schemaNodes.length
  return [...columns.values()].sort((a, b) => Number(b.document) - Number(a.document) || rank(a) - rank(b))
    .map(column => {
      const sameName = variants.get(column.name)!
      if (sameName.length === 1) return column
      const versions = [...revisions.get(column.key)!.values()].sort((a, b) => a.revisionNumber - b.revisionNumber)
      const showTemplate = families.get(column.name)!.size > 1
      const label = versions.map(r => (showTemplate ? r.name + ' ' : '') + 'v' + r.revisionNumber).join(', ')
      const base = column.name + ' · ' + (label || 'variant ' + (sameName.indexOf(column.key) + 1))
      // Template names can repeat and a real field may already be called e.g. “Date · v1”.
      let name = base, index = 2
      while (usedNames.has(name)) name = base + ' (' + index++ + ')'
      usedNames.add(name)
      return { ...column, name }
    })
}

/** A member's values grouped into its records (by the ordinal their path names) and its document values. */
export function gridLayout(page: DurablePage): GridLayout {
  const document = new Map<string, GridValue>()
  const records = new Map<string, { key: string; index: number; values: Map<string, GridValue> }>()
  for (const value of page.values) {
    const key = gridFieldKey(value)
    if (value.node.valueSource) { document.set(key, value); continue }
    let record = records.get(value.recordId)
    if (!record) {
      const index = typeof value.path[1] === 'number' ? value.path[1] : records.size
      record = { key: value.recordId, index, values: new Map() }
      records.set(value.recordId, record)
    }
    record.values.set(key, value)
  }
  return { document, records: [...records.values()].sort((a, b) => a.index - b.index) }
}

/** A saved value a decision applies to: reviewable, unlike a missing or unread one. */
export const reviewable = (value: GridValue) => value.processing === 'saved'

/** A value the model found nothing for: filled in by an edit, or emptied again (`PENDING`), as in the document. */
export const fillable = (value: GridValue) => value.processing === 'absent'

/** A missing value the researcher filled in. */
export const filledIn = (value: GridValue) => fillable(value) && value.correction?.decision.action === 'EDITED'

/** A reviewable value with no decision yet (or one set back to To check). */
export const toCheck = (value: GridValue) =>
  reviewable(value) && (!value.correction || value.correction.decision.action === 'PENDING')

/** A value a bulk Approve may decide: To check and with one reading. A Value Disagreement is approved only by
 *  choosing a reading, which the document's review offers. */
export const bulkApprovable = (value: GridValue) => toCheck(value) && !value.disagreement

/** A value the researcher has decided: approved, edited or rejected. */
export const decided = (value: GridValue) => reviewable(value) && !toCheck(value)

/** Keep the same keys for rendering and bulk decisions, including document values exactly once. */
export function* layoutEntries(layout: GridLayout) {
  yield* layout.document
  for (const record of layout.records) yield* record.values
}

/** The correction a grid decision saves: the same body the document's review saves (`durableReviewMachine`), bound to
 *  the value's latest revision so a concurrent decision reports a conflict instead of being overwritten. Setting a
 *  value back to To check (`PENDING`) keeps its model value and guides nothing. */
export function decisionBody(value: GridValue, snapshotVersion: number, action: GridAction, edited?: unknown) {
  const draft = reviewDraft(value)
  const expectedRevision = reviewRevision(value)
  if (action === 'PENDING')
    return { expectedRevision, snapshotVersion, action, value: value.modelValue, included: false, evidence: [] }
  return {
    expectedRevision, snapshotVersion, action,
    value: action === 'EDITED' ? edited : draft.value,
    included: draft.included, evidence: draft.evidence,
    ...(action === 'APPROVED' && draft.choices ? { choices: draft.choices } : {}),
  }
}

/** Whether a member's latest results can be marked reviewed now: every saved value decided, and not reviewed as they
 *  stand (`reviewState`: changed since it was marked counts as not reviewed). */
export const finalizable = (page: DurablePage) =>
  reviewState(page) !== 'reviewed' && page.total > 0 && page.reviewCounts.toCheck === 0
