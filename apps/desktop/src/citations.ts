import type { DurableValue, ResultPath } from 'extraction/durable-contract'
import { isRecord } from 'extraction/schema'
import { segmentPage } from 'extraction/parsed-document'
import { cellNode } from 'extraction/table-cell-review'

type Citation = { kind: 'exact' | 'indirect' | 'none'; page?: number; boxes?: number[][]; text?: string }

export function scalar(value: DurableValue, path: ResultPath) {
  if (!value.path.every((part, i) => part === path[i])) return
  let at = value.modelValue
  for (const step of path.slice(value.path.length))
    at = typeof step === 'number' && Array.isArray(at) ? at[step]
      : typeof step === 'string' && isRecord(at) && Object.hasOwn(at, step) ? at[step] : undefined
  return at != null && typeof at !== 'object' ? at : undefined
}

// The reader may also link a premise, an accepted label or a quote for a proposal.
export function printed(value: unknown, raw: string) {
  const clean = (s: string) => s.normalize('NFKC').replace(/\u00ad/g, '').replace(/-\s*\n\s*(?=\p{Ll})/gu, '')
    .trim().replace(/\s+/g, ' ').toLowerCase()
  if (typeof value !== 'number') return clean(String(value)) === clean(raw)
  const number = clean(raw).replace(/−/g, '-').replace(/[\s'’]/g, '')
  return /^[+-]?(?:\d+[.,]?\d*|[.,]\d+)(?:e[+-]?\d+)?$/.test(number) && Number(number.replace(',', '.')) === value
}

export function evidence(value: DurableValue, path: ResultPath): Citation[] {
  const results: Citation[] = []
  const at = scalar(value, path)
  if (at !== undefined) for (const { producer: link } of value.evidence) {
    if (path.length !== link.path.length || path.some((part, i) => part !== link.path[i])) continue
    const location = 'spans' in link ? link : link.location
    const kind = link.verbatim && (!('support' in link) || link.support === 'literal') &&
      location && printed(at, location.raw) && cellNode(value.node, path.slice(value.path.length))?.evidencePolicy !== 'derived' ? 'exact' : 'indirect'
    const fallback = link.bbox_pt ? [link.bbox_pt] : []
    results.push({ kind, page: link.page, boxes: link.value_boxes_pt ?? fallback, text: location?.raw })
    const groups = link.alternative_boxes_pt ?? []
    for (const group of groups)
      results.push({ kind, page: segmentPage(group.segment) ?? undefined, boxes: group.boxes_pt })
    location?.alternatives?.forEach(([first], i) => {
      if (!groups.some(g => g.occurrence === i + 1 || g.occurrence == null && g.segment === first.segment))
        results.push({ kind, page: segmentPage(first.segment) ?? undefined, boxes: first.segment === link.segment && (first.cell ?? null) === (link.cell ?? null) ? fallback : [] })
    })
  }
  return results.length ? results : [{ kind: 'none' }]
}
