import { schemaPathNames, type SchemaNode } from './schema.js'
import { segmentPage } from './parsed-document.js'
import { withCellEdits, type CellEdit } from './table-cell-review.js'

/** Kept for native replay identity. Retired placeholders cannot be reviewed, counted or exported. */
export const RETIRED_NATIVE_PLACEHOLDER = 'native-empty-reconciled'
export function isRetiredNativePlaceholder(value: { readonly lineage?: unknown }): boolean {
  return Array.isArray(value.lineage) && value.lineage.includes(RETIRED_NATIVE_PLACEHOLDER)
}

/** A disagreeing place's dotted field names inside its value; '' is the value itself. */
export const partName = (node: SchemaNode, path: readonly string[]): string => schemaPathNames(node,path)?.join('.') ?? ''

/** Where an alternative was read: the pages of its segments, as "p. 3" or "pp. 3–4, 9". */
export function originPages(segments: readonly string[]): string | null {
  const pages = [...new Set(segments.map(segmentPage).filter((page): page is number => page !== null))].sort((a,b)=>a-b)
  if (!pages.length) return null
  const ranges: string[] = []
  for (let i=0; i<pages.length; i++) {
    const first=pages[i]; let last=first
    while (i+1<pages.length && pages[i+1]===last+1) last=pages[++i]
    ranges.push(first===last?String(first):`${first}–${last}`)
  }
  return `${pages.length===1?'p.':'pp.'} ${ranges.join(', ')}`
}

/** The value a researcher's decision gives its field: an edit, or the readings chosen at a Value Disagreement;
 *  otherwise `model`, by default the model's own value. The cells the researcher edited one by one stand in the chosen
 *  readings and in the model's value alike; a whole-value edit is the value. */
export function reviewedValue(value: {readonly modelValue: unknown; readonly path?: readonly (string | number)[]; readonly editedCells?: readonly CellEdit[];
  readonly correction?: {readonly decision: {readonly action: string; readonly value?: unknown; readonly choices?: unknown}} | null},
  model: unknown = withCellEdits(value.modelValue, value.path ?? [], value.editedCells)): unknown {
  const decision = value.correction?.decision
  if (decision?.action === 'EDITED') return decision.value
  return decision?.choices ? withCellEdits(decision.value, value.path ?? [], value.editedCells) : model
}

/** A value the model found nothing for (`absent`) that the researcher filled in: its edit is the value. A missing value
 *  takes only a fill-in (an edit) or its undo, never an approval or a rejection. */
export const filledIn = (value: {readonly processing: string; readonly correction?: {readonly decision: {readonly action: string}} | null}) =>
  value.processing === 'absent' && value.correction?.decision.action === 'EDITED'
