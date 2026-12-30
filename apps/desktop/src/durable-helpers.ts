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

/** In queries with a job named j, only decisions projected onto its current
 * snapshot invalidate a finalization. A cell decision stays on its snapshot. */
export const liveDecisionRevision = `coalesce((
  SELECT max(cor.revision) FROM correction cor
  WHERE cor.job=j.id AND (cor.slot='[]' OR cor.version=j.version)
), 0)`

/** One revision must account for all saved, reviewable values in a pilot. */
export const savedRevisionSql = `CASE WHEN count(DISTINCT json_extract(body,'$.schemaRevisionId'))
  FILTER (WHERE json_extract(body,'$.processing')='saved') = 1
  THEN min(json_extract(body,'$.schemaRevisionId')) FILTER (WHERE json_extract(body,'$.processing')='saved')
END`

/** In queries with a job named j. Bind RETIRED_NATIVE_PLACEHOLDER to the parameter. */
export const liveSavedRevision = `(SELECT ${savedRevisionSql} FROM part
  WHERE job=j.id AND until IS NULL AND path LIKE '["snapshot","values",%'
    AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.lineage') WHERE value=?))`

const hash = (body: unknown) => createHash('sha256').update(canonicalJson(body)).digest('hex')

export { projectEvidenceLink } from 'extraction/durable-review'
export { isRetiredNativePlaceholder } from 'extraction/value-disagreement'
export { stripDisplayEvidence } from 'extraction/durable-feedback'

export function legacyValueDigest(value: DurableValue): string {
  const readings = value.disagreement
    ?.map(entry => JSON.stringify([entry.path, entry.alternatives.map(a => JSON.stringify(a.value)).sort()]))
    .sort()
  return createHash('sha256')
    .update(JSON.stringify([value.recordId, value.fieldId, value.node, value.processing, value.modelValue, readings]))
    .digest('hex')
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
        // Cell approvals and cell edits belong strictly to their named snapshot (ADR 0049).
        if (row.snapshotVersion === snapshotVersion) {
          projected = row
          approvedCells = row.decision.approvedCells ? row.decision.approvedCells.map(p => [...p]) : []
          editedCells = row.decision.editedCells
            ? row.decision.editedCells.map(e => ({ ...e, path: [...e.path] }))
            : []
          hasLegacyCells = false
          legacyApproved.clear()
          legacyEdited.clear()
        }
      } else {
        if (row.snapshotVersion !== snapshotVersion || !value || row.digest !== legacyValueDigest(value)) continue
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
