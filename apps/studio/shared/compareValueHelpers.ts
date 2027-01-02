import type { EvidenceLink } from 'extraction/durable-types'
import type { DurableExportValue } from 'extraction-result-export'
import type { SchemaNode } from 'extraction/schema'

export type ReviewEvidenceLink = EvidenceLink & { readonly occurrenceIds?: readonly string[] }

export function boxAnchorPage(anchorId: string): number | null {
  const match = /^b_p([1-9]\d*)(?:_\d+_\d+_\d+_\d+){1,64}$/.exec(anchorId)
  return match ? Number(match[1]) : null
}

/** A field's name as the researcher reads it in Results and on a mark: `site_name` and `siteName` as "site name" (its
 *  element capitalises the first letter). The Template keeps the name as written. */
export const fieldWords = (name: string) =>
  name.replace(/_+/g, ' ').replace(/([a-z\d])([A-Z])(?=[a-z])/g, (_, before: string, capital: string) => `${before} ${capital.toLowerCase()}`).trim()

/** Preserve the shape of typed composite values while showing absent values clearly. */
export const shownValue = (value: unknown) =>
  value === null || value === undefined || value === '' ? 'No value'
    : typeof value === 'object' ? JSON.stringify(value) : String(value)

const filled = (value: unknown) => value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0)

/** One item of a list of objects: its filled values in its fields' order, e.g. "Anna Jensen · 1852". */
function itemText(children: readonly SchemaNode[] | undefined, item: Record<string, unknown>): string {
  const values = children ? children.map(child => item[child.name]) : Object.values(item)
  return values.filter(filled).map(value => Array.isArray(value) ? value.map(shownValue).join(', ') : shownValue(value)).join(' · ')
}

/** A composite value in one line, its contents first: a list's items ("Anna, Peter"; an object item its filled values),
 *  an object's fields with their values. The full value is in its expansion. */
export function reviewedValueSummary(node: SchemaNode | null, value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return shownValue(null)
    const objects = value.some(each => each !== null && typeof each === 'object' && !Array.isArray(each))
    return value.map(each => each !== null && typeof each === 'object' && !Array.isArray(each)
      ? itemText(node?.children, each as Record<string, unknown>) || shownValue(null) : shownValue(each)).join(objects ? '; ' : ', ')
  }
  if (node?.type === 'object' && value && typeof value === 'object') {
    const fields = value as Record<string, unknown>
    return node.children.filter(child => filled(fields[child.name]))
      .map(child => `${fieldWords(child.name)}: ${reviewedValueSummary(child, fields[child.name])}`).join(' · ') || shownValue(null)
  }
  return shownValue(value)
}

type EditEvidence = { readonly anchorId: string; readonly occurrenceIds?: readonly string[] }

/** An edit may outlive its model link. Only decode the selection validated on its own Snapshot. */
function savedEditBox(correction: DurableExportValue['correction'], { anchorId, occurrenceIds }: EditEvidence, page: number) {
  const decision = correction?.decision
  if (decision?.action !== 'EDITED' || !occurrenceIds?.length || !Number.isSafeInteger(page)) return
  const saved = decision.evidence?.some(item => item.anchorId === anchorId && item.occurrenceIds.length === occurrenceIds.length
    && item.occurrenceIds.every((id, i) => id === occurrenceIds[i]))
  if (!saved) return

  // Direct anchors encode every box in hundredths of a point. Preserve indices when only one was selected.
  const points = anchorId.split('_').slice(2).map(Number)
  if (!points.every(Number.isSafeInteger)) return
  const valueBoxes = []
  for (let i = 0; i < points.length; i += 4) {
    const [x0, y0, x1, y1] = points.slice(i, i + 4).map(n => n / 100)
    if (x0 >= x1 || y0 >= y1) return
    valueBoxes.push({ x0, y0, x1, y1 })
  }
  const ids = new Set(valueBoxes.map((_, i) => `${anchorId}_${i}`))
  if (occurrenceIds.every(id => ids.delete(id))) return { page, valueBoxes }
}

export function correctionEvidenceLink(
  value: Pick<DurableExportValue, 'path' | 'correction'> & { readonly links: readonly EvidenceLink[] },
  evidence: EditEvidence,
): ReviewEvidenceLink {
  // A segment can print several values. Its model word marks do not describe the researcher's edit.
  const page = boxAnchorPage(evidence.anchorId)
  const saved = page === null ? undefined
    : value.links.find(link => link.evidenceAnchorId === evidence.anchorId) ?? savedEditBox(value.correction, evidence, page)
  return {
    resultPath: value.path,
    evidenceAnchorId: evidence.anchorId,
    occurrenceIds: evidence.occurrenceIds,
    ...(saved?.valueBoxes?.length ? { valueBoxes: saved.valueBoxes } : {}),
    ...(saved?.page !== undefined ? { page: saved.page } : {}),
  }
}

/** The whole value's Evidence: an edit uses only its own correction Evidence. */
export function valueEvidenceLink(value: Pick<DurableExportValue, 'path' | 'editedCells' | 'correction'> & { links: readonly EvidenceLink[] }): ReviewEvidenceLink | null {
  const decision = value.correction?.decision
  // A passage that printed a cell the researcher edited is not the reviewed value's Evidence.
  const edited = new Set(value.editedCells?.map(edit => JSON.stringify(edit.path)))
  if (decision?.action !== 'EDITED') return value.links.find(link => !edited.has(JSON.stringify(link.resultPath))) ?? null
  const evidence = decision.evidence?.[0]
  return evidence ? correctionEvidenceLink(value, evidence) : null
}

/** The model extraction's own Evidence, independent of any researcher correction or cell edits. */
export function modelEvidenceLink(value: { readonly processing?: string; readonly links: readonly EvidenceLink[] }): ReviewEvidenceLink | null {
  if (value.processing !== undefined && value.processing !== 'saved') return null
  return value.links[0] ?? null
}

/** Evidence link consistent with the active comparison basis (`model` vs `reviewed`). */
export function evidenceLinkForBasis(
  value: Pick<DurableExportValue, 'path' | 'editedCells' | 'correction'> & { readonly processing?: string; readonly links: readonly EvidenceLink[] },
  basis: 'model' | 'reviewed',
): ReviewEvidenceLink | null {
  if (basis === 'model') return modelEvidenceLink(value)
  const decision = value.correction?.decision
  if (decision?.action === 'REJECTED') return null
  if (value.processing === 'absent') {
    if (decision?.action !== 'EDITED') return null
    const evidence = decision.evidence?.[0]
    return evidence ? correctionEvidenceLink(value, evidence) : null
  }
  if (value.processing !== undefined && value.processing !== 'saved') return null
  return valueEvidenceLink(value)
}

/** Deep typed equality for extracted/reviewed values so display formatting never hides structural or type differences. */
export function areTypedValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false
  }
  const leftIsArray = Array.isArray(left)
  const rightIsArray = Array.isArray(right)
  if (leftIsArray || rightIsArray) {
    if (!leftIsArray || !rightIsArray) return false
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      if (!areTypedValuesEqual(left[i], right[i])) return false
    }
    return true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord).filter((k) => leftRecord[k] !== undefined)
  const rightKeys = Object.keys(rightRecord).filter((k) => rightRecord[k] !== undefined)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false
    if (!areTypedValuesEqual(leftRecord[key], rightRecord[key])) return false
  }
  return true
}
