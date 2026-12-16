import type { EvidenceLink } from 'extraction/durable-types'
import type { DurableExportValue } from 'extraction-result-export'
import type { SchemaNode } from 'extraction/schema'

export type ReviewEvidenceLink = EvidenceLink & { readonly occurrenceIds?: readonly string[]; readonly page?: number }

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

/** The whole value's Evidence: an edit uses only its own correction Evidence. */
export function valueEvidenceLink(value: Pick<DurableExportValue, 'path' | 'editedCells' | 'correction'> & { links: readonly EvidenceLink[] }): ReviewEvidenceLink | null {
  const decision = value.correction?.decision
  // A passage that printed a cell the researcher edited is not the reviewed value's Evidence.
  const edited = new Set(value.editedCells?.map(edit => JSON.stringify(edit.path)))
  if (decision?.action !== 'EDITED') return value.links.find(link => !edited.has(JSON.stringify(link.resultPath))) ?? null
  const evidence = decision.evidence?.[0]
  return evidence ? { resultPath: value.path, evidenceAnchorId: evidence.anchorId, occurrenceIds: evidence.occurrenceIds } : null
}
