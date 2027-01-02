/** Business rules for a fixed review cut. The caller owns authorization, locks, storage and error transport. */
import type { z } from 'zod'
import type { durableCellApprovalSchema, durableCorrectionSchema, DurableValue, ResultPath } from './durable-contract.js'
import { adaptedCorrection, correctionValueFits, fieldMeaning, modelDigest, resolvedValue, stableJson } from './durable-feedback.js'
import { boxEvidenceLink, plainEvidenceLink, unifiedEvidenceLink } from './kei-evidence.js'
import type { SchemaNode } from './schema.js'
import { cellNode, tableCellReview, type CellEdit } from './table-cell-review.js'
import { isRetiredNativePlaceholder } from './value-disagreement.js'

export const DOCUMENT_HISTORY_LIMIT = 100

export type ReviewPageInput = {
  snapshotVersion?: number
  assessmentVersion?: number
  feedbackVersion?: number
  offset?: number
  limit?: number
  valueId?: string
}

/** Version zero is the initial cut. Finalization requires a published result. */
export function committedVersion(version: number, latest: number, minimum: 0 | 1 = 0): boolean {
  return Number.isInteger(version) && version >= minimum && version <= latest
}

/** Only an internal whole-snapshot read may bypass pagination. Never take that flag from the request. */
export function reviewPageWindow(input: ReviewPageInput, options?: { unbounded?: boolean }) {
  const offset = input.offset ?? 0
  const limit = options?.unbounded
    ? (input.limit ?? Number.MAX_SAFE_INTEGER)
    : Math.min(input.limit ?? 100, 500)
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) return null
  return { offset, limit }
}

/** Absent fields can be filled by an edit and set back by undo. */
export const fillsMissing = (action: string | undefined) => action === 'EDITED' || action === 'PENDING'

type ReviewCorrection = {
  candidate?: { meaning: string; node: SchemaNode; modelDigest: string } | null
  decision: { action: z.output<typeof durableCorrectionSchema>['action']; value?: unknown; choices?: unknown }
}

export function reviewFits(correction: ReviewCorrection, value: DurableValue, legacyMatch = false): boolean {
  const { candidate, decision } = correction
  if (!candidate) return legacyMatch
  if (candidate.meaning !== fieldMeaning(value.node)) return false
  if (decision.action === 'EDITED') return adaptedCorrection(candidate.node, value.node, decision.value) !== undefined
  return candidate.modelDigest === modelDigest(value)
}

/** A fitting edit is adapted to the current node. Incompatible corrections stay historical. */
export function reviewProjection<C extends ReviewCorrection>(saved: C | null, value: DurableValue, legacyMatch = false) {
  const compatible = saved === null || reviewFits(saved, value, legacyMatch)
  const correction = compatible && saved ? {
    ...saved,
    decision: {
      ...saved.decision,
      ...(saved.decision.action === 'EDITED' && saved.candidate
        ? { value: adaptedCorrection(saved.candidate.node, value.node, saved.decision.value) } : {}),
    },
  } : null
  return {
    correction,
    historicalCorrection: compatible ? null : saved,
    correctionCompatibility: compatible ? 'compatible' as const : 'incompatible' as const,
  }
}

/** A cut closes only after every saved reading carries a current, compatible decision. */
export function reviewComplete(
  values: readonly DurableValue[],
  cutFor: (value: DurableValue) => { correction: ReviewCorrection | null; legacyMatch?: boolean },
): boolean {
  return values.every(value => {
    if (value.processing !== 'saved' || isRetiredNativePlaceholder(value)) return true
    const { correction, legacyMatch } = cutFor(value)
    return !!correction && correction.decision.action !== 'PENDING' && reviewFits(correction, value, legacyMatch)
  })
}

type Revision = { schemaRevisionId: string; revisionNumber: number; templateName?: string }

export function historyRevisions(
  head: { selectionId: string; pendingSelectionId?: string | null },
  published: Iterable<string>,
  revisionOf: (selectionId: string) => Revision | undefined,
) {
  const revisions = new Map<string, Revision>()
  for (const id of new Set([...published, head.selectionId])) {
    const revision = revisionOf(id)
    if (revision) revisions.set(revision.schemaRevisionId, revision)
  }
  return {
    schemaRevisions: [...revisions.values()].sort(
      (a, b) => a.revisionNumber - b.revisionNumber || a.schemaRevisionId.localeCompare(b.schemaRevisionId),
    ),
    pendingSchemaRevision: head.pendingSelectionId && head.pendingSelectionId !== head.selectionId
      ? revisionOf(head.pendingSelectionId) ?? null : null,
  }
}

/** Value identity includes the source revision. Do not fetch readings for other revisions. */
export function valueHistoryWindow<T>(shown: readonly T[], anchor: string, revisionOf: (row: T) => string) {
  const others = new Set<string>()
  const same = shown.filter(row => {
    const revision = revisionOf(row)
    if (revision === anchor) return true
    others.add(revision)
    return false
  })
  return { same, untraceableRevisions: others.size }
}

/** Pass the latest whole-value decision only. Cell decisions never approve a historical reading (ADR 0049). */
export function historyReading(
  value: DurableValue, revisionNumber: number, whole: ReviewCorrection | null, legacyMatch = false, templateName?: string,
) {
  const { correction, correctionCompatibility } = reviewProjection(whole, value, legacyMatch)
  const decision = correction?.decision
  return {
    schemaRevision: { schemaRevisionId: value.schemaRevisionId, revisionNumber, ...(templateName ? { templateName } : {}) },
    node: value.node,
    processing: value.processing,
    modelValue: value.modelValue,
    disagreement: value.disagreement ?? null,
    decision: decision ? {
      action: decision.action,
      ...(decision.action === 'EDITED' || decision.choices ? { value: decision.value } : {}),
    } : null,
    decisionIncompatible: correctionCompatibility === 'incompatible',
  }
}

type FeedbackCandidate = { fieldId: string; meaning: string; node: SchemaNode; value: unknown }

export function feedbackCompatibility(fields?: readonly SchemaNode[]) {
  const nodes = new Map<string, SchemaNode>()
  function visit(items: readonly SchemaNode[]) {
    for (const node of items) {
      nodes.set(node.id, node)
      if (node.children) visit(node.children)
    }
  }
  if (fields) visit(fields)
  return (candidate: FeedbackCandidate | null): 'not_evaluated' | 'compatible' | 'incompatible' => {
    if (!fields) return 'not_evaluated'
    const node = candidate && nodes.get(candidate.fieldId)
    return node && fieldMeaning(node) === candidate.meaning
      && adaptedCorrection(candidate.node, node, candidate.value) !== undefined ? 'compatible' : 'incompatible'
  }
}

export function projectEvidenceLink(producer: DurableValue['evidence'][number]['producer'], anchorId: string) {
  if ('kind' in producer) return boxEvidenceLink(producer, anchorId)
  return 'support' in producer ? unifiedEvidenceLink(producer, anchorId) : plainEvidenceLink(producer, anchorId)
}

type CellCut = { approvedCells?: ResultPath[]; editedCells?: CellEdit[] }
type Cut<C> = CellCut & { correction: C | null; reviewRevision?: number; legacyMatch?: boolean; check?: DurableValue['check'] }

export function projectReviewPage<C extends ReviewCorrection>(
  values: readonly DurableValue[],
  cutFor: (value: DurableValue) => Cut<C>,
) {
  const projected = values.map(value => {
    const { correction, reviewRevision, approvedCells, editedCells, legacyMatch, check } = cutFor(value)
    return {
      ...value,
      ...(check === undefined ? {} : { check }),
      links: value.evidence.map(({ anchorId, producer }) => projectEvidenceLink(producer, anchorId)),
      ...reviewProjection(correction, value, legacyMatch),
      ...(reviewRevision === undefined ? {} : { reviewRevision }),
      ...(approvedCells === undefined ? {} : { approvedCells }),
      ...(editedCells === undefined ? {} : { editedCells }),
    }
  })
  return { projected, reviewCounts: countReviews(projected) }
}

export function countReviews(values: readonly {
  processing: string
  lineage?: unknown
  correction?: { decision: { action: string } } | null
}[]) {
  const reviewCounts = { required: 0, approved: 0, edited: 0, rejected: 0, toCheck: 0 }
  for (const value of values) {
    if (value.processing !== 'saved' || isRetiredNativePlaceholder(value)) continue
    reviewCounts.required++
    switch (value.correction?.decision.action) {
      case 'APPROVED': reviewCounts.approved++; break
      case 'EDITED': reviewCounts.edited++; break
      case 'REJECTED': reviewCounts.rejected++; break
      default: reviewCounts.toCheck++
    }
  }
  return reviewCounts
}

/** Local privacy screening may require omitting source context altogether. */
export function reviewCandidate(
  id: string, value: DurableValue,
  decision: { value?: unknown; evidence?: readonly unknown[] },
  sourceRevisionId: string, context: Record<string, unknown> | null | void,
) {
  return {
    id, fieldId: value.fieldId, meaning: fieldMeaning(value.node), node: value.node,
    modelDigest: modelDigest(value), value: decision.value ?? null,
    sourceContext: context === null ? null : stableJson({
      ...context, sourceRevisionId, recordId: value.recordId, modelValue: value.modelValue,
    }),
    grounded: Boolean(decision.evidence?.length),
  }
}

type Invalid = (message: string) => never

export function valueDecision(value: DurableValue, input: z.output<typeof durableCorrectionSchema>, invalid: Invalid) {
  if (input.action === 'EDITED' && !correctionValueFits(value.node,input.value)) invalid('The correction does not fit its producing field.')
  if (value.processing === 'absent' && input.action === 'EDITED' && input.value === null) invalid('Enter a value.')
  // Approving a Value Disagreement saves the reading chosen at each place and the value they make.
  const choosing = input.action === 'APPROVED' && (input.choices !== undefined || value.disagreement !== undefined)
  const decision = choosing ? {...input,value:resolvedValue(value,input.choices ?? [])} : input
  if (choosing && decision.value === undefined) invalid('Choose one reading for each part of this value whose readings disagree.')
  return decision
}

/** Apply one validated cell command to the original table's paths, preserving any whole approval. */
export function cellDecision<D extends { action: string }>(
  value: DurableValue, input: z.output<typeof durableCellApprovalSchema>,
  wholeDecision: D | undefined, prior: CellCut | undefined, invalid: Invalid,
) {
  const cells = tableCellReview(value)
  const eligible = new Set(cells.paths.map(path=>JSON.stringify(path)))
  const changedPaths = new Map((input.paths ?? [input.path!]).map(path=>[JSON.stringify(path),path]))
  const requested = [...changedPaths.keys()]
  if (requested.some(key=>!eligible.has(key)))
    invalid('Choose a populated original table cell.')
  const paths = prior?.approvedCells ?? [], priorEdits = prior?.editedCells ?? []
  if (wholeDecision?.action === 'EDITED' || wholeDecision?.action === 'REJECTED')
    invalid('Undo the whole-value decision before reviewing its original cells.')
  const approvals = new Set(paths.map(path=>JSON.stringify(path)))
  const edits = new Map(priorEdits.map(edit=>[JSON.stringify(edit.path),edit.value]))
  if (input.value !== undefined) {
    // A cell is approved as read or edited, never both: its edit replaces an earlier edit only.
    const key = JSON.stringify(input.path), relative = input.path!.slice(value.path.length), node = cellNode(value.node,relative)
    if (approvals.has(key)) invalid('Undo this cell\'s approval before editing it.')
    if (!node || !correctionValueFits(node,input.value)) invalid('The correction does not fit its producing field.')
    const read = relative.reduce<unknown>((at,step)=>at !== null && typeof at === 'object' ? (at as Record<string|number,unknown>)[step] : undefined,value.modelValue)
    if (input.value === read) invalid('Enter a value that differs from the extracted one, or approve the cell.')
    edits.set(key,input.value)
  } else {
    if (input.approved && requested.some(key=>edits.has(key))) invalid('Undo this cell\'s edit before approving it.')
    if (requested.some(key=>(approvals.has(key) || edits.has(key)) === input.approved))
      invalid(input.approved ? 'This cell is already approved.' : 'This cell has no approval to undo.')
    for (const key of requested) if (input.approved) approvals.add(key); else { approvals.delete(key); edits.delete(key) }
  }
  // shortcut: decisions store the approved paths so far, switch to per-path events if large tables make history expensive.
  const approvedCells = cells.paths.filter(path=>approvals.has(JSON.stringify(path)))
  const editedCells: CellEdit[] = cells.paths.flatMap(path=>{const key=JSON.stringify(path);return edits.has(key)?[{path,value:edits.get(key)!}]:[]})
  const complete = cells.wholeValue && approvedCells.length + editedCells.length === cells.paths.length
  const action = wholeDecision?.action === 'APPROVED' || complete ? 'APPROVED' as const : 'PENDING' as const
  const decision = {
    ...(wholeDecision?.action === 'APPROVED' ? wholeDecision : { action, evidence: [], included: false }),
    approvedCells, ...(editedCells.length ? { editedCells } : {}),
    expectedRevision: input.expectedRevision, snapshotVersion: input.snapshotVersion,
  }
  const changes = [...changedPaths.values()].map(path=>input.value !== undefined
    ? {path,state:'edited' as const,value:input.value}
    : {path,state:input.approved ? 'approved' as const : 'pending' as const})
  const tableCounts = { eligible: cells.paths.length, approved: approvedCells.length, edited: editedCells.length }
  return { decision, cells: changes, action, tableCounts }
}
