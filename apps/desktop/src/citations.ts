import type { DurableValue, ResultPath } from 'extraction/durable-contract'
import { isRecord, type SchemaNode } from 'extraction/schema'
import { segmentPage } from 'extraction/parsed-document'
import { cellNode } from 'extraction/table-cell-review'

type Excerpt = { before: string; after: string }
export type DisplayValue = DurableValue & { excerpt?: Excerpt }
type Citation = { area?: boolean; excerpt?: Excerpt; kind: 'exact' | 'indirect' | 'none'; page?: number; boxes?: number[][]; text?: string }

// Match extract.locate.date_printings. Never infer the month from a numeric short date.
function datePrintings(iso: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(iso) || iso.startsWith('0000')) return
  const date = new Date(iso)
  if (!Number.isFinite(date.valueOf()) || !date.toISOString().startsWith(iso)) return
  const month = date.getUTCMonth()
  const en = 'January February March April May June July August September October November December'.split(' ')[month]
  const it = 'gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split(' ')[month]
  const day = iso.slice(-2).replace(/^0/, '0?'), year = iso.slice(0, 4), space = '[ \u00a0\u202f]+'
  return new RegExp('^(?:' + iso + '|' + day + space + '(?:' + en + '|' + it + ')' + space + year +
    '|' + en + space + day + ',?' + space + year + ')$', 'i')
}

export function scalar(value: DurableValue, path: ResultPath) {
  if (!value.path.every((part, i) => part === path[i])) return
  let at = value.modelValue, node: SchemaNode | undefined = value.node, policy = node.evidencePolicy ?? 'quoted'
  for (const step of path.slice(value.path.length)) {
    node = node && cellNode(node, [step])
    policy = node?.evidencePolicy ?? policy
    at = typeof step === 'number' && Array.isArray(at) ? at[step]
      : typeof step === 'string' && isRecord(at) && Object.hasOwn(at, step) ? at[step] : undefined
  }
  if (at == null || typeof at === 'object') return
  const calendar = policy === 'quoted' && (node?.itemType ?? node?.type) === 'date' && typeof at === 'string' && datePrintings(at)
  return { value: at, calendar, policy }
}

// The reader may also link a premise, an accepted label or a quote for a proposal.
export function printed({ value, calendar }: NonNullable<ReturnType<typeof scalar>>, raw: string) {
  if (calendar) return calendar.test(raw)
  const clean = (s: string) => s.normalize('NFKC').replace(/\u00ad/g, '').replace(/-\s*\n\s*(?=\p{Ll})/gu, '')
    .trim().replace(/\s+/g, ' ').toLowerCase()
  if (typeof value !== 'number') return clean(String(value)) === clean(raw)
  const number = clean(raw).replace(/−/g, '-').replace(/[\s'’]/g, '')
  return /^[+-]?(?:\d+[.,]?\d*|[.,]\d+)(?:e[+-]?\d+)?$/.test(number) && Number(number.replace(',', '.')) === value
}

export function evidence(value: DisplayValue, path: ResultPath): Citation[] {
  const results: Citation[] = []
  const at = scalar(value, path)
  if (at !== undefined) for (const { producer: link } of value.evidence) {
    if (path.length !== link.path.length || path.some((part, i) => part !== link.path[i])) continue
    if ('kind' in link) {
      const hasBoxes = Boolean(link.boxes_pt?.length)
      const kind = link.support === 'literal' && hasBoxes && printed(at, link.text) && at.policy !== 'derived'
        ? 'exact' : 'indirect'
      results.push({ kind, page: link.page, boxes: link.boxes_pt ?? [], ...(link.text ? { text: link.text } : {}) })
      continue
    }
    const location = 'spans' in link ? link : link.location
    const kind = link.verbatim && (!('support' in link) || link.support === 'literal') &&
      location && printed(at, location.raw) && at.policy !== 'derived' ? 'exact' : 'indirect'
    const fallback = link.bbox_pt ? [link.bbox_pt] : []
    const area = !link.value_boxes_pt && fallback.length > 0
    results.push({ kind, page: link.page, boxes: link.value_boxes_pt ?? fallback, text: location?.raw,
      ...(area && { area: true }), ...(area && kind === 'exact' && value.excerpt && { excerpt: value.excerpt }) })
    const groups = link.alternative_boxes_pt ?? []
    for (const group of groups)
      results.push({ kind, page: segmentPage(group.segment) ?? undefined, boxes: group.boxes_pt })
    location?.alternatives?.forEach(([first], i) => {
      if (!groups.some(g => g.occurrence === i + 1 || g.occurrence == null && g.segment === first.segment)) {
        const boxes = first.segment === link.segment && (first.cell ?? null) === (link.cell ?? null) ? fallback : []
        results.push({ kind, page: segmentPage(first.segment) ?? undefined, boxes, ...(boxes.length && { area: true }) })
      }
    })
  }
  return results.length ? results : [{ kind: 'none' }]
}
