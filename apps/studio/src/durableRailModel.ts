import type { DurablePage, DurableValue } from 'extraction/durable-types'
import type { DurableExportValue } from 'extraction-result-export'
import { anchorText, type ParsedDocument } from 'extraction/parsed-document'
import type { SchemaNode } from 'extraction/schema'
import { tableCellReview } from 'extraction/table-cell-review'
import type { EvidenceLink } from 'extraction/durable-types'
import { filledIn, isRetiredNativePlaceholder, originPages, partName, reviewedValue } from 'extraction/value-disagreement'
import { linkOrigin } from './linkOrigin'
import type { DurableState } from './durableExtractionApi'
import type { StatusLine } from './ResultsHeader'
import { reasonNames } from './reviewQueue'
import { correctionEvidenceLink, valueEvidenceLink, type ReviewEvidenceLink } from '../shared/compareValueHelpers'
export { correctionEvidenceLink, valueEvidenceLink, type ReviewEvidenceLink }
import { evidenceCheck, isNotReviewable, type AssessmentReason, type RailModel, type RailRecord, type RailRow, type ReviewAction, type ReviewPriority } from './reviewVocabulary'

export type RetainedValue = DurablePage['values'][number]
/** The saved value and reviewed fields needed to draw the rail, independent of the store's revision metadata. */
type ReviewValue = DurableValue & Omit<DurableExportValue, 'links'> & { links: readonly EvidenceLink[] }

/** What the run has planned: the Catalog records discovery found (by ordinal, with the page each starts on), those
 *  with a model call still unanswered, the record fields a record being read shows as placeholders, and the page the
 *  run started from (records are read nearest it first). */
export type RunProgress = {
  records: readonly { ordinal: number; page: number | null; recordId?: string; entryOrdinal?: number }[] | null
  reading: ReadonlySet<number>
  fields: readonly string[]
  startPage: number | null
  /** The replies being generated for the records being read, shown in their placeholders. */
  preview?: readonly FieldPreview[]
}

/** A model call's reply so far: its fields, and the paths still being written. Display only. */
export type FieldPreview = {capture:string;record?:number|null;values:Record<string,unknown>;open:(string|number)[][]}

/** One scalar part of an object or list value (a nested field, a table cell, a list entry) at its full result path, with
 *  the model link located to exactly that path. `key` names it among the marks: its value's id and its path. A cell the
 *  researcher decided is `approved`: as read, or (`edited`) with their own value in place of the `extracted` one. */
export type ValuePart = { key: string; path: readonly (string | number)[]; name: string; value: unknown; link: EvidenceLink | null; reviewable?: boolean; approved?: boolean; edited?: boolean; extracted?: unknown; readLink?: EvidenceLink | null }

export const partKey = (valueId: string, path: readonly (string | number)[]) => `${valueId}#${JSON.stringify(path)}`
/** The keys of the cells the researcher decided, approved or edited. */
export const decidedCells = (value: ReviewValue) =>
  new Set([...value.approvedCells ?? [], ...value.editedCells?.map(edit => edit.path) ?? []].map(path => partKey(value.id, path)))
/** The value a mark key names, itself or through one of its parts (value ids are digests, never with `#`). */
export const markValueId = (key: string) => key.split('#', 1)[0]!
/** Whether the mark keyed `key` is the selection `selected`'s: the value itself, or one of its parts. The value's
 *  correction Evidence (`{id}#correction`) is the whole decision's, so it lights with the value and with any of its parts. */
export const ownsMark = (selected: string, key: string) => key === selected || key.startsWith(`${selected}#`) || key === `${markValueId(selected)}#correction`

/** One index per saved object, built on first use and dropped with it: each row of a table looks up its link, anchor and
 *  judgments, so a search per row would make a large table quadratic. */
function indexed<Owner extends object, Index>(build: (owner: Owner) => Index) {
  const built = new WeakMap<Owner, Index>()
  return (owner: Owner) => { let index = built.get(owner); if (!index) built.set(owner, index = build(owner)); return index }
}
/** Each key's items in their order; the first is the one `find` returns. */
function byKey<Item>(items: readonly Item[], key: (item: Item) => string) {
  const groups = new Map<string, Item[]>()
  for (const item of items) { const at = key(item), group = groups.get(at); if (group) group.push(item); else groups.set(at, [item]) }
  return groups
}
const linksByPath = indexed((links: ReviewValue['links']) => byKey(links, link => JSON.stringify(link.resultPath)))
const anchorsById = indexed((document: ParsedDocument) => byKey(document.evidence_index.anchors, anchor => anchor.anchor_id))
type Check = NonNullable<RetainedValue['check']>
const judgmentsByPath = indexed((check: Extract<Check, { protocol: 1 }>) => byKey(check.judgments, judgment => JSON.stringify(judgment.path)))
const assessmentByPath = indexed((check: Extract<Check, { protocol: 2 }>) => {
  const groups = byKey(check.judgments, judgment => JSON.stringify(judgment.path))
  const reasons = new Map<string, AssessmentReason[]>()
  for (const [path, group] of groups) {
    const doubts = new Set<AssessmentReason>()
    for (const judgment of group) if (judgment.label === 0) doubts.add(judgment.technique)
    if (group.every(judgment => judgment.label === null)) doubts.add('unavailable')
    reasons.set(path, [...doubts])
  }
  return reasons
})

/** Older links can omit the source text. Look up only the cited passage when checking a printed boolean. */
export function reviewLinkDoubt(link: EvidenceLink, value: unknown, document: ParsedDocument | null, action?: ReviewAction) {
  if (action === 'EDITED' || action === 'REJECTED') return null
  let text: string | undefined
  if (document && typeof value === 'boolean' && link.verbatim === false && link.location?.raw == null && link.grounding?.raw == null) {
    const anchor = anchorsById(document).get(link.evidenceAnchorId)?.[0]
    if (anchor) text = anchorText(document, anchor)
  }
  return evidenceCheck(link, undefined, value, text)
}

/** The parts of an object or list value as shown (an edit or the chosen readings, else the model's), in schema order; a
 *  scalar value has none. A part keeps the model's link to its path only where the model read the same there. In an
 *  edited list an index can name another item, so an item keeps its links only where the list keeps its length and the
 *  item reads once in the model's and once in the edit, at the same index; no insert, drop or reorder of equal items. */
export function valueParts(value: ReviewValue): ValuePart[] {
  if (value.node.type !== 'object' && value.node.type !== 'array') return []
  const parts: ValuePart[] = []
  const action = value.correction?.decision.action
  const eligible = action === 'EDITED' || action === 'REJECTED' ? [] : tableCellReview(value).paths
  const cells = new Set(eligible.map(path=>JSON.stringify(path)))
  const approvals = new Set(value.approvedCells?.map(path=>JSON.stringify(path)))
  const edits = new Set(value.editedCells?.map(edit=>JSON.stringify(edit.path)))
  // A cell edit names its cell, and a chosen reading its place: every other cell stays at the model's own index, with
  // its link.
  const byCell = action !== 'EDITED'
  // Two readings are the same whatever their keys' order; an unedited value's parts are the model's own.
  // shortcut: an edited list's moved, resized or repeated items and a row with one edited cell lose their links; upgrade
  // when an edit carries each item's model index.
  const json = (at: unknown) => JSON.stringify(at, (_, each) => each && typeof each === 'object' && !Array.isArray(each)
    ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => a < b ? -1 : 1)) : each)
  const same = (a: unknown, b: unknown) => a === b || json(a) === json(b)
  const links = linksByPath(value.links)
  const part = (path: (string | number)[], name: string[], at: unknown, read: unknown, kept: boolean) => {
    const place = JSON.stringify(path)
    parts.push({key: partKey(value.id, path), path, name: name.join(' › '), value: at,
      link: kept && same(at, read) ? links.get(place)?.[0] ?? null : null,
      reviewable: cells.has(place), approved: cells.has(place) && (approvals.has(place) || edits.has(place)),
      ...(cells.has(place) && edits.has(place) ? {edited: true, extracted: read, readLink: links.get(place)?.[0] ?? null} : {})})
  }
  const walk = (node: SchemaNode, at: unknown, read: unknown, path: (string | number)[], name: string[], kept: boolean) => {
    const field = (from: unknown, child: string) => from && typeof from === 'object' ? (from as Record<string, unknown>)[child] : null
    if (node.type === 'object') for (const child of node.children) walk(child, field(at, child.name), field(read, child.name), [...path, child.name], [...name, child.name], kept)
    else if (node.type === 'array') {
      const items = Array.isArray(at) ? at : [], reads = Array.isArray(read) ? read : [], unchanged = same(items, read)
      items.forEach((item, index) => {
        const model = reads[index], once = (list: unknown[]) => list.filter(each => same(each, item)).length === 1
        const keep = kept && (byCell || unchanged || items.length === reads.length && same(item, model) && once(items) && once(reads))
        if (!node.children) part([...path, index], [...name, `#${index + 1}`], item, model, keep)
        else for (const child of node.children) walk(child, field(item, child.name), field(model, child.name), [...path, index, child.name], [...name, `#${index + 1}`, child.name], keep)
      })
    }
    else part(path, name, at, read, kept)
  }
  walk(value.node, reviewedValue(value), value.modelValue, [...value.path], [value.node.name], true)
  return parts
}

/** One colour per top-level field, in schema order and cycling, so neighbouring values' marks and rows tell apart; a part
 *  keeps its field's. Never the only signal: a mark's name and a row's label say the field. */
const FIELD_COLORS = ['#4e79a7', '#f28e2b', '#59a14f', '#e15759', '#76b7b2', '#b07aa1', '#c9a227', '#9c755f']
export const fieldColor = (fields: readonly string[], name: string) => {
  const index = fields.indexOf(name)
  return index < 0 ? undefined : FIELD_COLORS[index % FIELD_COLORS.length]
}
/** The colour of a mark several values share: their field's while they agree, else a neutral ink, so a passage that
 *  supports values of several fields claims none of them. Each value's own mark and row keep its field's colour. */
export const sharedColor = (colors: readonly (string | undefined)[]) =>
  colors.every(color => color === colors[0]) ? colors[0] : 'var(--color-ink-faint)'
/** The Evidence tokens a field's colour overrides on its marks and rail rows; none keeps the one Evidence colour. */
export const evidenceColorVars = (color: string | undefined): Record<string, string> => color ? {'--color-ev': color,
  '--color-ev-soft': `color-mix(in srgb, ${color} 24%, white)`, '--color-ev-ghost': `color-mix(in srgb, ${color} 12%, white)`} : {}

/** Most to least in need of a look; a value takes the first that any scalar it holds has. */
const PRIORITIES: readonly ReviewPriority[] = ['unsupported', 'uncertain', 'failed', 'to-verify', 'supported']
/** One scalar's verdicts read together, labels only: opposite labels are uncertain, never an unsupported verdict, and
 *  a check that gave no label adds nothing to one that did. */
function scalarPriority(judged: NonNullable<RetainedValue['check']>['judgments']): ReviewPriority {
  const labels = new Set(judged.map(each => each.label))
  if (labels.has(0)) return labels.has(1) ? 'uncertain' : 'unsupported'
  if (labels.has(1)) return 'supported'
  return judged.some(each => each.status === 'unavailable') ? 'failed' : 'to-verify'
}
/** What a value's support check says of it, from the check alone; null when no checker judged it. With `path`, that
 *  one part's. */
export function reviewPriority(check: RetainedValue['check'], path?: readonly (string | number)[]): ReviewPriority | null {
  const support = check?.protocol === 2 ? check.support : check
  if (!support) return null
  const scalars = path ? [judgmentsByPath(support).get(JSON.stringify(path)) ?? []] : [...judgmentsByPath(support).values()]
  const found = new Set(scalars.filter(judged => judged.length > 0).map(scalarPriority))
  return PRIORITIES.find(each => found.has(each)) ?? null
}

function linkedModelValue(value: ReviewValue, link: EvidenceLink): unknown {
  if (!value.path.every((key, index) => link.resultPath[index] === key)) return undefined
  let leaf = value.modelValue
  for (const key of link.resultPath.slice(value.path.length)) {
    if (leaf === null || typeof leaf !== 'object' || !Object.hasOwn(leaf, key)) return undefined
    leaf = (leaf as Record<string | number, unknown>)[key]
  }
  return leaf
}

/** Identity and producing types come from the fixed saved page; edits use their correction Evidence.
 * Display paths never identify a correction or transfer a decision. With `part`, the row's Evidence
 * is that part's own link (or none), page and chip; `durableRailModel` sets table cells' own approval kind. */
export function durableRailRow(value: ReviewValue, document: ParsedDocument | null, part?: ValuePart): RailRow {
  const action = value.correction?.decision?.action
  const link: ReviewEvidenceLink | null = part ? part.link : valueEvidenceLink(value)
  const anchor = document && link ? anchorsById(document).get(link.evidenceAnchorId)?.[0] : undefined
  const selectedIds = link?.occurrenceIds
  const observation = selectedIds
    ? anchor?.producer_observations.find(each => selectedIds.includes(each.occurrence_id))
    : anchor?.producer_observations[0]
  const page = observation?.page_number ?? link?.page ?? null
  const disagreement=value.disagreement?.map(entry=>({
    part:partName(value.node,entry.path),path:entry.path,
    alternatives:entry.alternatives.map(alternative=>({
      value:alternative.value,pages:originPages(alternative.segments),
    })),
  }))
  const filled = filledIn(value)
  const kind = filled ? 'edited' : value.processing !== 'saved' ? value.processing === 'absent' ? 'missing' : 'not-reviewable'
    : action === 'APPROVED' ? 'approved' : action === 'EDITED' ? 'edited' : action === 'REJECTED' ? 'rejected' : 'to-check'
  const checkedAction = action === 'PENDING' ? undefined : action
  const doubt = link ? reviewLinkDoubt(link, part ? part.value : linkedModelValue(value, link), document, checkedAction) : null
  const origin = link ? linkOrigin(link) : null
  const priority = reviewPriority(value.check, part?.path)
  const assessmentReasons = value.check?.protocol === 2
    ? assessmentByPath(value.check).get(JSON.stringify(part?.path ?? value.path)) : undefined
  const composite = !part && (value.node.type === 'object' || value.node.type === 'array')
  // The reason is the extracted value's, read from the model's own link whatever was decided since: an edit shows its
  // correction Evidence and a rejection no doubt, and neither may move the value in the review order.
  // An edited cell shows no Evidence, yet its reason stays the extracted cell's, read from the model's own link.
  const read = part ? (part.edited ? part.readLink ?? null : part.link) : value.links[0] ?? null
  const inexact = read && reviewLinkDoubt(read, part ? (part.edited ? part.extracted : part.value) : linkedModelValue(value, read), document)
  const reason = value.processing !== 'saved' ? null : disagreement ? 'Different readings in the source'
    : composite ? null : !read ? (value.grounding === 'provisional' ? null : 'Source not found') : inexact ? 'Not an exact match' : null
  return {
    key: value.id, resultPath: value.path, name: value.node.name,
    value: reviewedValue(value), extracted: value.modelValue,
    kind, link,
    // A missing value has no Evidence to check, during the run or after it.
    chip: {text: disagreement ? 'different readings' : value.processing === 'absent' && !filled ? 'missing' : value.grounding === 'provisional' && !link ? 'unverified' : !link ? 'no source'
      : `${page === null ? 'linked' : `p.${page}`}${doubt ? ' · not exact' : ''}`,
      style: doubt ? 'doubtful' : origin === 'rule' ? 'rule' : link ? 'link' : 'neutral'},
    evidence: disagreement ? {label:'Different readings',detail:'Pick one, or edit.'} : filled && !link
      ? {label:'Filled in by you', detail:'No source linked.'}
      : !link && value.processing === 'saved' && value.grounding === 'provisional' ? {label:'Source unverified', detail:'This reading has no verified source yet.'}
      : !link ? {label: value.processing === 'absent' ? 'No value' : value.processing === 'saved' ? 'Source not found' : 'Not read yet',
      detail: value.processing === 'saved' ? 'Please check it in the document.'
        : value.processing === 'absent' ? 'Nothing found in the document.' : 'Can be checked once it is read.'} : null,
    doubt, reason, priority, assessmentReasons, changed: false, disagreement, page,
    retained: {reviewable: value.processing === 'saved', fillable: value.processing === 'absent',
      attribution: value.historicalCorrection ? 'Your earlier decision no longer fits this value.' : undefined},
  }
}

/** A field of a record still being read: a placeholder, or what its call has written so far; never a saved value. */
const placeholder = (ordinal: number, name: string, streamed: readonly FieldPreview[] = []): RailRow => {
  const call = streamed.find(each => Object.hasOwn(each.values, name))
  return {
    key: `reading:${ordinal}:${name}`, resultPath: ['records', ordinal, name], name, value: call?.values[name] ?? null, extracted: null, kind: 'reading',
    link: null, chip: call?.open.some(path => path[0] === name) ? {text: 'writing', style: 'neutral'} : null,
    evidence: null, doubt: null, changed: false, page: null,
  }
}

export function durableRailModel(page: DurablePage | { values: readonly ReviewValue[] }, document: ParsedDocument | null, progress: RunProgress | null = null,
  fieldOrder: readonly string[] = []): RailModel {
  const planned = new Map(progress?.records?.map(record => [record.ordinal, record]) ?? [])
  const plannedById = new Map(progress?.records?.flatMap(record => record.recordId ? [[record.recordId, record] as const] : []) ?? [])
  const groups = new Map<string, RailRecord>()
  const documentRows: RailRow[] = []
  for (const value of page.values) {
    if (isRetiredNativePlaceholder(value)) continue
    const row = durableRailRow(value, document)
    if ((row.kind === 'to-check' || row.kind === 'approved') && !row.disagreement) {
      const parts = valueParts(value).filter((part) => part.value != null && part.value !== '')
      row.parts = parts.map((part) => ({
        ...durableRailRow(value, document, part),
        key: part.key, name: part.name, resultPath: [...part.path], value: part.value, extracted: part.edited ? part.extracted : part.value,
        kind: part.reviewable ? (part.edited ? 'edited' : part.approved ? 'approved' : 'to-check') : row.kind,
        ...(part.reviewable ? { cell: true as const } : {}),
      }))
    } else if ((row.kind === 'edited' || row.kind === 'rejected') && !row.disagreement && (value.node.type === 'object' || value.node.type === 'array')) {
      const original = { ...value, correction: null }
      const parts = valueParts(original).filter((part) => part.value != null && part.value !== '')
      if (parts.length > 0) {
        row.partReasons = [...new Set(parts.flatMap((part) => reasonNames(durableRailRow(original, document, part))))]
      }
    }
    if (value.node.valueSource) { documentRows.push(row); continue }
    let record = groups.get(value.recordId)
    if (!record) {
      // Join saved records to displayed scopes by canonical recordId first, falling back to ordinal only when
      // the planned entry carries no conflicting recordId (legacy plans without recordId).
      const ordinal = typeof value.path[1] === 'number' ? value.path[1] : planned.size + groups.size
      const byId = plannedById.get(value.recordId)
      const byOrdinal = planned.get(ordinal)
      const matchedPlan = byId ?? (byOrdinal && byOrdinal.recordId === undefined ? byOrdinal : undefined)
      record = {key: value.recordId, retained: true, index: ordinal, label: `Record ${ordinal + 1}`,
        page: matchedPlan?.page ?? row.page, state: 'finished', rows: [], toCheck: 0}
      groups.set(value.recordId, record)
    }
    record.rows.push(row)
    if (row.kind === 'to-check') record.toCheck++
  }
  // Saved values arrive in id order: show each record's fields, and the document's, in schema order; a field the
  // schema does not name keeps its place after them (a stable sort).
  const rank = (row: RailRow) => { const at = fieldOrder.indexOf(row.name); return at < 0 ? fieldOrder.length : at }
  const bySchema = (a: RailRow, b: RailRow) => rank(a) - rank(b)
  documentRows.sort(bySchema)
  for (const record of groups.values()) record.rows.sort(bySchema)
  // An explicit `entryOrdinal` on a planned record claims that active discovery call index so inactive retained
  // records at the same visible ordinal never falsely mirror another entry's live reading state or preview.
  const claimedEntryOrdinals = new Set(
    (progress?.records ?? []).flatMap(record => record.entryOrdinal !== undefined ? [record.entryOrdinal] : []),
  )
  const activeCallOrdinal = (record: NonNullable<RunProgress['records']>[number] | undefined): number | undefined => {
    if (!record) return undefined
    if (record.entryOrdinal !== undefined) return record.entryOrdinal
    return claimedEntryOrdinals.has(record.ordinal) ? undefined : record.ordinal
  }
  if (progress) {
    for (const [recordId, record] of groups.entries()) {
      const byId = plannedById.get(recordId)
      const byOrdinal = planned.get(record.index)
      const matchedPlan = byId ?? (byOrdinal && byOrdinal.recordId === undefined ? byOrdinal : undefined)
      const callOrdinal = activeCallOrdinal(matchedPlan)
      if (callOrdinal === undefined || !progress.reading.has(callOrdinal)) continue
      record.state = 'reading'
      const streamed = progress.preview?.filter(each => each.record === callOrdinal) ?? []
      const existingNames = new Set(record.rows.map(row => row.name))
      for (const name of progress.fields) {
        if (!existingNames.has(name) || streamed.some(each => Object.hasOwn(each.values, name))) {
          record.rows.push(placeholder(record.index, name, streamed))
        }
      }
      record.rows.sort(bySchema)
    }
  }
  const read = new Set([...groups.values()].map(record => record.index))
  const waiting = (progress?.records ?? []).filter(record =>
    record.recordId !== undefined ? !groups.has(record.recordId) : !read.has(record.ordinal)
  ).map((record): RailRecord => {
    const callOrdinal = activeCallOrdinal(record)
    const reading = callOrdinal !== undefined && progress!.reading.has(callOrdinal)
    const streamed = callOrdinal !== undefined ? progress!.preview?.filter(each => each.record === callOrdinal) : undefined
    return {key: record.recordId ? `planned:${record.recordId}` : `planned:${record.ordinal}`, index: record.ordinal,
      label: `Record ${record.ordinal + 1}`, page: record.page,
      state: reading ? 'reading' : 'queued', toCheck: 0, rows: reading ? progress!.fields.map(name => placeholder(record.ordinal, name, streamed)) : []}
  })
  const start = progress?.startPage ?? null
  const distance = (record: RailRecord) => start === null || record.page === null ? 0 : Math.abs(record.page - start)
  const records = [...groups.values(), ...waiting].sort((a, b) => distance(a) - distance(b) || a.index - b.index)
  const rows = [...documentRows, ...[...groups.values()].flatMap(record => record.rows)]
  const retainedRows = rows.filter(row => row.retained !== undefined)
  const count = (kind: RailRow['kind']) => retainedRows.filter(row => row.kind === kind).length
  return {document: documentRows, records, counts: {
    toCheck: count('to-check'), approved: count('approved'), edited: count('edited'), rejected: count('rejected'),
    required: retainedRows.filter(row => row.retained!.reviewable).length,
    doubtful: retainedRows.reduce((count, row) => count + (row.parts?.length ? row.parts.filter(part => part.doubt).length : Number(Boolean(row.doubt))), 0),
    notReviewable: retainedRows.filter(row => isNotReviewable(row.kind)).length,
  }}
}

/** The status line for a durable Extraction: its lifecycle, and how far the run is. */
/** Where the shown results stand with their review: marked reviewed (its review names this cut, or an earlier cut whose
 *  decisions here are unchanged), changed since it was marked, or not marked. The Decision Version is the Project's, so
 *  a later cut that only other documents changed keeps the review. */
export function reviewState(page: Pick<DurablePage,'finalization'> & {review?: DurablePage['review'] | undefined}): 'reviewed' | 'changed' | 'none' {
  if (page.finalization) return 'reviewed'
  return page.review ? page.review.changed ? 'changed' : 'reviewed' : 'none'
}

export function statusLine(state:DurableState,model:RailModel,article:boolean,finalized:boolean):StatusLine {
  // Until discovery ends the records listed are those found so far (a pipelined run reads them meanwhile): no total.
  // Include retained historical records present in `model.records` so the denominator never falls below `read`.
  const planned=state.recordsFinal&&state.records?Math.max(state.records.length,model.records.length):null,read=model.records.filter(record=>record.state==='finished').length
  const found=state.discovery?.found.length??0
  const kept=model.records.length+model.document.length>0
  switch(state.status) {
    case 'QUEUED': return {mark:'spinner',word:'Queued',rest:'· waiting for the extraction worker'}
    case 'RUNNING': return article?{mark:'spinner',word:'Reading the document',rest:''}
      :planned!==null?{mark:'spinner',word:'Reading records',rest:`· ${read} of ${planned}`}
      :found>0||read>0?{mark:'spinner',word:'Finding records',rest:`· ${found} found so far${read>0?` · ${read} read`:''}`}
      :{mark:'spinner',word:'Starting',rest:'· finding records…'}
    case 'PAUSING': return {mark:'spinner',word:'Pausing',rest:'· saving the calls in flight'}
    case 'STOPPING': return {mark:'spinner',word:'Stopping',rest:'· the run ends after the current call'}
    case 'PAUSED': return {mark:'incomplete',word:'Paused',rest:article?'':planned!==null?`· ${read} of ${planned} records read`
      :read>0?`· ${read} ${read===1?'record':'records'} read`:''}
    case 'STOPPED': return {mark:'stopped',word:'Stopped',rest:kept?'· its saved values stay':'· nothing to review'}
    case 'FAILED': return {mark:'failed',word:'Failed',rest:'',failure:'Its saved values stay; Retry continues the unfinished work.'}
    default: return finalized?{mark:'saved',word:'Reviewed',rest:''}
      :{mark:'completed',word:'Completed',rest:article?'· one record':`· ${read===0?'no records found':`${read} ${read===1?'record':'records'} found`}`}
  }
}
