import { resultPart, schemaPathNames, type SchemaNode } from './schema.js'
import type { DurableValue } from './durable-contract.js'
import type { TextSpan } from './types.js'
import { segmentPage } from './parsed-document.js'
import { withCellEdits, type CellEdit } from './table-cell-review.js'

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

/** Locations and cited context attached to this exact typed reading at this saved result path. */
export type DisagreementSource = {anchorId: string; kind: 'location' | 'context'; spans: readonly TextSpan[]; raw?: string}

export function alternativeSources(links: DurableValue['evidence'] | undefined, path: readonly (string | number)[], reading: unknown) {
  const evidence: DisagreementSource[] = []
  for (const {anchorId, producer} of links ?? []) {
    if (!('alternativeValue' in producer) || producer.alternativeValue !== reading
        || producer.path.length !== path.length || !path.every((step, index) => producer.path[index] === step)) continue
    if (producer.location) evidence.push({anchorId, kind: 'location', spans: producer.location.spans, raw: producer.location.raw})
    else if (producer.context) evidence.push({anchorId, kind: 'context', spans: producer.context})
  }
  return evidence.length ? {evidence} : {}
}

/** At a disputed place only a chosen reading has reviewed model Evidence. Its competitors remain in extracted history. */
export function reviewedLinks<T extends {resultPath?: readonly (string | number)[]; alternativeValue?: unknown}>(value: {
  links?: readonly T[]; path: readonly (string | number)[]; node: SchemaNode; disagreement?: DurableValue['disagreement']
  correction?: {decision: {action: string; value?: unknown; choices?: unknown}} | null
}): readonly T[] {
  const links = value.links ?? []
  const decision = value.correction?.decision
  if (!value.disagreement) return links
  if (decision?.action === 'REJECTED') return []
  const contested = new Set(value.disagreement.map(entry => JSON.stringify([...value.path, ...(schemaPathNames(value.node, entry.path) ?? [])])))
  return links.filter(link => {
    if (!link.resultPath) return false
    if (!contested.has(JSON.stringify(link.resultPath))) return link.alternativeValue === undefined
    return decision?.action === 'APPROVED' && Boolean(decision.choices) && link.alternativeValue !== undefined
      && link.alternativeValue === link.resultPath.slice(value.path.length).reduce<unknown>(resultPart, decision.value)
  })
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
