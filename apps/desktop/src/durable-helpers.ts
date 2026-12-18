import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DurableValue, ResultPath } from 'extraction/durable-contract'
import {
  adaptedCorrection,
  correctionSourceContext,
  correctionValueFits,
  fieldMeaning,
  modelDigest,
  resolvedValue,
  stableJson,
} from 'extraction/durable-feedback'
import { plainEvidenceLink, unifiedEvidenceLink } from 'extraction/kei-evidence'
import { tableCellReview, type CellEdit } from 'extraction/table-cell-review'
import { canonicalJson, durableStatusOf } from './queue.ts'

export {
  adaptedCorrection,
  correctionSourceContext,
  correctionValueFits,
  durableStatusOf,
  fieldMeaning,
  modelDigest,
  resolvedValue,
  stableJson,
}

export const CELLS_SLOT = '__cells__'

const hash = (body: unknown) => createHash('sha256').update(canonicalJson(body)).digest('hex')

export function isRetiredNativePlaceholder(value: { lineage?: unknown }): boolean {
  return Array.isArray(value.lineage) && value.lineage.includes('native-empty-reconciled')
}

export function legacyValueDigest(value: DurableValue): string {
  const readings = value.disagreement
    ?.map(entry => JSON.stringify([entry.path, entry.alternatives.map(a => JSON.stringify(a.value)).sort()]))
    .sort()
  return createHash('sha256')
    .update(JSON.stringify([value.recordId, value.fieldId, value.node, value.processing, value.modelValue, readings]))
    .digest('hex')
}

type ProducerLink = DurableValue['evidence'][number]['producer']

/**
 * Projects a durable value's producer link onto the review rail's `EvidenceLink`
 * via the shared zero-DB helpers in `packages/extraction/src/kei-evidence.ts`.
 */
export function projectEvidenceLink(producer: ProducerLink, evidenceAnchorId: string) {
  return 'support' in producer
    ? unifiedEvidenceLink(producer, evidenceAnchorId)
    : plainEvidenceLink(producer, evidenceAnchorId)
}

export function stripDisplayEvidence(evidence: DurableValue['evidence']): DurableValue['evidence'] {
  return evidence.map(link => {
    const p = link.producer as Record<string, unknown>
    if (!('location' in p) && !('value_boxes_pt' in p) && !('alternative_boxes_pt' in p)) return link
    const { location: _l, value_boxes_pt: _b, alternative_boxes_pt: _ab, ...rest } = p
    return { ...link, producer: rest as ProducerLink }
  })
}

export const sha256Canonical = hash

export type CutDecisionShape = {
  action: 'APPROVED' | 'EDITED' | 'REJECTED' | 'PENDING'
  value?: unknown
  path?: ResultPath
  choices?: unknown[]
  approvedCells?: ResultPath[]
  editedCells?: CellEdit[]
  evidence?: { anchorId: string; occurrenceIds: string[] }[]
  included?: boolean
  expectedRevision?: number
  snapshotVersion?: number
}

export type FoldableCorrectionRow = {
  id: string
  valueId: string
  revision: number
  feedbackVersion: number
  snapshotVersion: number
  slot: string
  digest: string
  decision: CutDecisionShape
}

export type CutState<T extends FoldableCorrectionRow = FoldableCorrectionRow> = {
  reviewRevision: number
  projected: T | null
  approvedCells?: ResultPath[]
  editedCells?: CellEdit[]
}

export function foldCutCorrections<T extends FoldableCorrectionRow>(
  rows: readonly T[],
  snapshotVersion: number,
  valuesById?: ReadonlyMap<string, DurableValue>,
): Map<string, CutState<T>> {
  const byValue = new Map<string, T[]>()
  for (const row of rows) {
    let list = byValue.get(row.valueId)
    if (!list) byValue.set(row.valueId, (list = []))
    list.push(row)
  }
  const out = new Map<string, CutState<T>>()
  for (const [valueId, list] of byValue) {
    let reviewRevision = 0
    let projected: T | null = null
    let approvedCells: ResultPath[] | undefined
    let editedCells: CellEdit[] | undefined
    let hasLegacyCells = false
    const legacyApproved = new Map<string, ResultPath>()
    const legacyEdited = new Map<string, CellEdit>()
    const value = valuesById?.get(valueId)
    for (const row of list) {
      if (row.revision > reviewRevision) reviewRevision = row.revision
      if (row.slot === '[]') {
        projected = row
        if (row.decision.action !== 'APPROVED') {
          approvedCells = undefined
          editedCells = undefined
          hasLegacyCells = false
          legacyApproved.clear()
          legacyEdited.clear()
        }
      } else if (row.slot === CELLS_SLOT) {
        const sameSnapshot = row.snapshotVersion === snapshotVersion
        const carriesForward =
          row.snapshotVersion < snapshotVersion &&
          value !== undefined &&
          row.digest === legacyValueDigest(value)
        if (sameSnapshot || carriesForward) {
          const rebase = (p: readonly (string | number)[]): ResultPath =>
            value &&
            p.length > value.path.length &&
            p[0] === 'records' &&
            p[2] === value.path[2] &&
            p[1] !== value.path[1]
              ? [p[0], value.path[1]!, ...p.slice(2)]
              : [...p]
          projected = row
          approvedCells = row.decision.approvedCells ? row.decision.approvedCells.map(rebase) : []
          editedCells = row.decision.editedCells
            ? row.decision.editedCells.map(e => ({ ...e, path: rebase(e.path) }))
            : []
          hasLegacyCells = false
          legacyApproved.clear()
          legacyEdited.clear()
        }
      } else {
        if (!value || row.digest !== legacyValueDigest(value)) continue
        hasLegacyCells = true
        const path = [...value.path, ...(JSON.parse(row.slot) as ResultPath)]
        if (row.decision.action === 'PENDING') {
          legacyApproved.delete(row.slot)
          legacyEdited.delete(row.slot)
        } else if (row.decision.action === 'APPROVED') {
          legacyEdited.delete(row.slot)
          legacyApproved.set(row.slot, path)
        } else if (row.decision.action === 'EDITED') {
          legacyApproved.delete(row.slot)
          legacyEdited.set(row.slot, { path, value: row.decision.value as CellEdit['value'] })
        }
      }
    }
    if (hasLegacyCells) {
      approvedCells = [...legacyApproved.values()]
      editedCells = [...legacyEdited.values()]
      if (value) {
        const cells = tableCellReview(value)
        const total = approvedCells.length + editedCells.length
        if (cells.wholeValue && total === cells.paths.length && (!projected || projected.decision.action === 'PENDING')) {
          const last = list.at(-1)!
          projected = {
            ...last,
            decision: { ...last.decision, action: 'APPROVED', approvedCells, ...(editedCells.length ? { editedCells } : {}) },
          }
        }
      }
    }
    out.set(valueId, {
      reviewRevision,
      projected,
      ...(approvedCells !== undefined ? { approvedCells } : {}),
      ...(editedCells !== undefined ? { editedCells } : {}),
    })
  }
  return out
}

export function digestableCutDecisions<T extends FoldableCorrectionRow>(cuts: ReadonlyMap<string, CutState<T>>) {
  return [...cuts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([valueId, state]) => {
      if (!state.projected) return []
      const decision =
        state.approvedCells === undefined
          ? state.projected.decision
          : {
              ...state.projected.decision,
              approvedCells: state.approvedCells,
              ...(state.editedCells?.length ? { editedCells: state.editedCells } : {}),
            }
      return [
        {
          id: state.projected.id,
          valueId,
          revision: state.projected.revision,
          feedbackVersion: state.projected.feedbackVersion,
          snapshotVersion: state.projected.snapshotVersion,
          decision,
        },
      ]
    })
}

export function computeCutDigestFromDb(
  db: DatabaseSync,
  jobId: string,
  snapshotVersion: number,
  feedbackVersion: number,
  valuesById?: ReadonlyMap<string, DurableValue>,
): string {
  const rows: FoldableCorrectionRow[] = db
    .prepare(
      `SELECT id,valueId,valueRevision,revision,version,slot,digest,decision
       FROM correction WHERE job=? AND revision<=? ORDER BY revision ASC`,
    )
    .all(jobId, feedbackVersion)
    .map(row => ({
      id: String(row.id),
      valueId: String(row.valueId),
      revision: Number(row.valueRevision),
      feedbackVersion: Number(row.revision),
      snapshotVersion: Number(row.version),
      slot: String(row.slot),
      digest: String(row.digest),
      decision: JSON.parse(String(row.decision)) as CutDecisionShape,
    }))
  const cuts = foldCutCorrections(rows, snapshotVersion, valuesById)
  return sha256Canonical(digestableCutDecisions(cuts))
}
