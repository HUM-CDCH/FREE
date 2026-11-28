/** Studio's review order on benchmark snapshots, walked by a simulated researcher (apps/parsing_service/experiments/review_signals/PROTOCOL.md §5).
 *  REVIEW_SIGNALS_INPUT names a JSON file written by apps/parsing_service/experiments/review_signals; the actions of
 *  each document and arm go to REVIEW_SIGNALS_OUTPUT. The researcher opens the first value to check, approves a value
 *  whose remaining scalars are all correct and rejects it otherwise, approves a correct table cell on its own, keeps no
 *  reason first, and lets Studio choose each next value as a saved decision does (`nextAfter`). Nothing here changes
 *  Studio: it imports the modules the results page uses. */
import { act, renderHook } from '@testing-library/react'
import type { DurablePage } from 'extraction/durable-types'
import { plainEvidenceLink, unifiedEvidenceLink } from '../../../../packages/extraction/src/kei-evidence'
import { durableRailModel, type RetainedValue } from '../../src/durableRailModel'
import { useReviewLearning } from '../../src/reviewLearning'
import { forwardItems, LEARN_AFTER, nextToCheck, oneByOneQueue, type QueueItem } from '../../src/reviewQueue'
import type { RailModel, RowKind } from '../../src/reviewVocabulary'

type Leaf = { key: string; path: (string | number)[]; error: boolean }
type Arm = {
  checks?: Record<string, RetainedValue['check']>
  drop?: 'no_source' | 'not_exact'
  /** Intended Phase 1 distinct-reason policy: per scalar key, list of independent technique reasons
   *  (e.g. ['token', 'nli']) or ['no_signal'] when all techniques abstained. */
  distinct?: Record<string, string[]>
}
export type Document = { values: (Omit<RetainedValue, 'links'> & { evidence: { anchorId: string; producer: never }[] })[];
  fieldOrder: string[]; leaves: Record<string, Leaf[]>; arms: Record<string, Arm> }
export type Action = { key: string; owner: string; cell: boolean; approved: boolean }

const EMPTY: ReadonlySet<string> = new Set()
const SAMPLE_EVERY = 3
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every(each => b.has(each))

/** The values as the results page reads them, with an arm's check, or with one review hint taken away. */
function arranged(document: Document, arm: Arm): RetainedValue[] {
  return document.values.map(({ evidence, ...value }) => {
    let links = evidence.map(({ anchorId, producer }) =>
      'support' in (producer as object) ? unifiedEvidenceLink(producer, anchorId) : plainEvidenceLink(producer, anchorId)) as RetainedValue['links']
    if (arm.drop === 'not_exact') links = links.map(link => ({ ...link, verbatim: true }))
    if (arm.drop === 'no_source') {
      const linked = new Set(links.map(link => JSON.stringify(link.resultPath)))
      const paths = (document.leaves[value.id] ?? []).map(leaf => leaf.path)
      links = [...links, ...paths.filter(path => !linked.has(JSON.stringify(path)))
        .map(path => ({ resultPath: path, evidenceAnchorId: 'benchmark-ablation', verbatim: true }))] as RetainedValue['links']
    }
    return { ...value, links, correction: null, check: arm.checks?.[value.id] ?? null } as unknown as RetainedValue
  })
}

function decisionFor(value: RetainedValue, remaining: Leaf[]) {
  const approved = !remaining.some(leaf => leaf.error)
  const choices = approved && value.disagreement
    ? value.disagreement.map(entry => ({ path: entry.path, value: entry.alternatives[0]?.value }))
    : undefined
  const decision = approved
    ? { action: 'APPROVED', ...(choices ? { choices, value: value.modelValue } : {}) }
    : { action: 'REJECTED' }
  return { approved, decision }
}

type DistinctInfo = { hard: string | null; soft: string[]; rank: number }

function distinctInfo(item: QueueItem, extra: Record<string, string[]>, settled: ReadonlySet<string>): DistinctInfo {
  const row = item.row
  if (row.reason === 'Source not found' && !row.disagreement && (row.value === null || typeof row.value !== 'object')) {
    return { hard: 'Source not found', soft: [], rank: 0 }
  }
  if (row.disagreement) return { hard: 'Different readings in the source', soft: [], rank: 2 }
  const soft: string[] = []
  if (row.reason === 'Not an exact match' || row.doubt) soft.push('Not an exact match')
  for (const reason of extra[item.key] ?? []) {
    if (!soft.includes(reason)) soft.push(reason)
  }
  const active = soft.filter(reason => !settled.has(reason))
  let rank = 5
  if (active.includes('Not an exact match')) rank = 1
  else if (active.includes('no_signal')) rank = 3
  else if (active.length > 0) rank = 4
  return { hard: null, soft, rank }
}

function distinctQueue(
  base: readonly QueueItem[],
  extra: Record<string, string[]>,
  settled: ReadonlySet<string>,
  sampled?: string[],
): QueueItem[] {
  const ranked = base.map(item => ({ item, info: distinctInfo(item, extra, settled) }))
  const isFirst = (info: DistinctInfo) => info.hard !== null || info.soft.some(reason => !settled.has(reason))
  const first = ranked.filter(({ info }) => isFirst(info)).sort((a, b) => a.info.rank - b.info.rank).map(({ item }) => item)
  const rest = ranked.filter(({ info }) => !isFirst(info)).map(({ item }) => item)
  if (!sampled?.length) return [...first, ...rest]
  const byKey = new Map(rest.map(item => [item.key, item]))
  const picked = sampled.flatMap(key => byKey.get(key) ?? [])
  const taken = new Set<string>()
  const sequence: QueueItem[] = []
  let eligible = 0
  for (const item of first) {
    sequence.push(item)
    eligible++
    const pick = eligible % SAMPLE_EVERY === 0 ? picked[eligible / SAMPLE_EVERY - 1] : undefined
    if (pick) {
      sequence.push({ ...pick, early: true })
      taken.add(pick.key)
    }
  }
  return [...sequence, ...rest.filter(item => !taken.has(item.key))]
}

function distinctSettled(
  inPlace: readonly QueueItem[],
  originalReasons: ReadonlyMap<string, readonly string[]>,
  extra: Record<string, string[]>,
  earned: ReadonlySet<string>,
  open: ReadonlySet<string>,
): Set<string> {
  const FINE = 0, BEFORE = 1, LEFT = 2, WRONG = 3
  const whole = new Map<string, number>()
  const seen = new Map<string, Set<string>>()
  const eligible = open.size === 0 ? earned : earned.size === 0 ? open : new Set([...earned, ...open])
  for (const item of inPlace) {
    const says = item.row.kind === 'approved' ? (eligible.size > 0 && !eligible.has(item.key) ? BEFORE : FINE)
      : item.row.kind === 'to-check' ? LEFT : item.row.kind === 'edited' || item.row.kind === 'rejected' ? WRONG : null
    if (says === null) continue
    whole.set(item.ownerKey, Math.max(whole.get(item.ownerKey) ?? FINE, says))
    const reasons = item.row.kind === 'edited' || item.row.kind === 'rejected'
      ? (originalReasons.get(item.ownerKey) ?? [distinctInfo(item, extra, EMPTY).hard ?? ''])
      : (() => {
        const info = distinctInfo(item, extra, EMPTY)
        return info.hard ? [info.hard] : info.soft.length ? info.soft : ['']
      })()
    for (const reason of reasons) {
      const owners = seen.get(reason) ?? new Set<string>()
      owners.add(item.ownerKey)
      seen.set(reason, owners)
    }
  }
  const wrongCount = (reason: string) => [...(seen.get(reason) ?? [])].filter(owner => whole.get(owner) === WRONG).length
  const fineCount = (reason: string) => [...(seen.get(reason) ?? [])].filter(owner => whole.get(owner) === FINE).length
  if (wrongCount('') > 0) return new Set()
  const next = new Set<string>()
  for (const reason of seen.keys()) {
    if (reason === '' || reason === 'Source not found' || reason === 'Different readings in the source') continue
    if (wrongCount(reason) === 0 && fineCount(reason) >= LEARN_AFTER) next.add(reason)
  }
  return next
}

/** Walk using the intended Phase 1 distinct-reason policy (independent settling per technique + all-abstained reason). */
export function walkDistinct(document: Document, arm: Arm): Action[] {
  const extra = arm.distinct ?? {}
  let values = arranged(document, arm)
  const modelOf = () => durableRailModel({ values } as unknown as DurablePage, null, null, document.fieldOrder)
  const initial = modelOf()
  const base = oneByOneQueue(initial, false)
  const originalReasons = new Map<string, string[]>()
  for (const item of base) {
    const info = distinctInfo(item, extra, EMPTY)
    const itemReasons = info.hard ? [info.hard] : info.soft.length ? info.soft : ['']
    const existing = originalReasons.get(item.ownerKey) ?? []
    for (const reason of itemReasons) if (!existing.includes(reason)) existing.push(reason)
    originalReasons.set(item.ownerKey, existing)
  }
  const firstAtStart = base.filter(item => {
    const info = distinctInfo(item, extra, EMPTY)
    return info.hard !== null || info.soft.length > 0
  })
  const wholeRest = base.filter(item => item.key === item.ownerKey && item.row.kind === 'to-check' && (() => {
    const info = distinctInfo(item, extra, EMPTY)
    return info.hard === null && info.soft.length === 0
  })())
  const sampleCount = Math.min(Math.floor(firstAtStart.length / SAMPLE_EVERY), wholeRest.length)
  const sampled = Array.from({ length: sampleCount }, (_, slot) => wholeRest[Math.floor((slot + 0.5) * wholeRest.length / sampleCount)]!.key)

  let open = new Set(base.filter(item => item.row.kind === 'to-check').map(item => item.key))
  let earned = new Set<string>()
  let settled = new Set<string>()
  const actions: Action[] = []
  let key = nextToCheck(distinctQueue(base, extra, settled, sampled), null)

  while (key) {
    const model = modelOf()
    const inPlace = oneByOneQueue(model, false)
    const queue = distinctQueue(inPlace, extra, settled, sampled)
    const item = queue.find(each => each.key === key)!
    const value = values.find(each => each.id === item.ownerKey)!
    const approvedCells = new Set((value.approvedCells ?? []).map(path => JSON.stringify(path)))
    const remaining = (document.leaves[value.id] ?? []).filter(leaf => !approvedCells.has(JSON.stringify(leaf.path)))
    const cellLeaf = item.row.cell ? remaining.find(leaf => leaf.key === item.key) : undefined
    const beforeSettled = settled

    let exclude: ((each: QueueItem) => boolean) | undefined
    let blocked: ReadonlySet<string> = EMPTY
    let nextInPlace: QueueItem[]
    let nextDecisions: ReadonlyMap<string, RowKind> | undefined
    if (cellLeaf && !cellLeaf.error) {
      const decided = { ...value, approvedCells: [...(value.approvedCells ?? []), cellLeaf.path] } as RetainedValue
      const approved = new Set([...approvedCells, JSON.stringify(cellLeaf.path)])
      values = values.map(each => each.id === value.id ? decided : each)
      actions.push({ key: item.key, owner: value.id, cell: true, approved: true })
      exclude = each => each.key.startsWith(`${value.id}#`) && approved.has(each.key.slice(value.id.length + 1))
      nextInPlace = oneByOneQueue(modelOf(), false)
    } else {
      const { approved, decision } = decisionFor(value, remaining)
      values = values.map(each => each.id === value.id ? { ...value, correction: { decision } } as unknown as RetainedValue : each)
      actions.push({ key: item.key, owner: value.id, cell: false, approved })
      blocked = new Set([value.id])
      nextDecisions = new Map([[value.id, approved ? 'approved' : 'rejected']])
      nextInPlace = oneByOneQueue(model, false, undefined, nextDecisions)
    }

    const afterModel = modelOf()
    const afterInPlace = oneByOneQueue(afterModel, false)
    const nextOpen = new Set(afterInPlace.filter(each => each.row.kind === 'to-check').map(each => each.key))
    const nextApproved = new Set(afterInPlace.filter(each => each.row.kind === 'approved').map(each => each.key))
    const nextEarned = new Set<string>()
    for (const k of earned) if (nextApproved.has(k)) nextEarned.add(k)
    for (const k of nextApproved) if (open.has(k)) nextEarned.add(k)

    const reasonsAfter = distinctSettled(nextInPlace, originalReasons, extra, earned, open)
    const afterQueue = distinctQueue(nextInPlace, extra, reasonsAfter, sampled)
    const canTake = (each: QueueItem) => each.row.kind === 'to-check' && !blocked.has(each.ownerKey) && !exclude?.(each)
    if (!sameSet(beforeSettled, reasonsAfter)) {
      const priority = afterQueue.find(each => {
        const info = distinctInfo(each, extra, reasonsAfter)
        return (info.hard !== null || info.soft.some(reason => !reasonsAfter.has(reason))) && canTake(each)
      })
      key = priority ? priority.key : (forwardItems(afterQueue, item.key, blocked).find(each => !exclude?.(each))?.key ?? null)
    } else {
      key = forwardItems(afterQueue, item.key, blocked).find(each => !exclude?.(each))?.key ?? null
    }
    open = nextOpen
    earned = nextEarned
    settled = distinctSettled(afterInPlace, originalReasons, extra, earned, open)
    if (actions.length > 100_000) throw new Error('the walk does not end')
  }
  return actions
}

export function walk(document: Document, arm: Arm): Action[] {
  if (arm.distinct !== undefined) return walkDistinct(document, arm)
  let values = arranged(document, arm)
  const modelOf = () => durableRailModel({ values } as unknown as DurablePage, null, null, document.fieldOrder)
  const { result, rerender } = renderHook(({ model }: { model: RailModel }) => useReviewLearning(model, true, false, true),
    { initialProps: { model: modelOf() } })
  const actions: Action[] = []
  let key = nextToCheck(oneByOneQueue(result.current.model!, true, result.current.sampled), null)
  while (key) {
    const queue = oneByOneQueue(result.current.model!, true, result.current.sampled)
    const item = queue.find(each => each.key === key)!
    const value = values.find(each => each.id === item.ownerKey)!
    const approvedCells = new Set((value.approvedCells ?? []).map(path => JSON.stringify(path)))
    const remaining = (document.leaves[value.id] ?? []).filter(leaf => !approvedCells.has(JSON.stringify(leaf.path)))
    const cellLeaf = item.row.cell ? remaining.find(leaf => leaf.key === item.key) : undefined
    const before = result.current.settled
    const current = modelOf()
    if (cellLeaf && !cellLeaf.error) {
      // As a cell approval does (DurableResults `onCellsChanged`): the new read, the approved cells excluded.
      const decided = { ...value, approvedCells: [...(value.approvedCells ?? []), cellLeaf.path] } as RetainedValue
      const approved = new Set([...approvedCells, JSON.stringify(cellLeaf.path)])
      values = values.map(each => each.id === value.id ? decided : each)
      actions.push({ key: item.key, owner: value.id, cell: true, approved: true })
      key = result.current.nextAfter(modelOf(), true, item.key, EMPTY,
        each => each.key.startsWith(`${value.id}#`) && approved.has(each.key.slice(value.id.length + 1)), before)
    } else {
      // As a saved decision does (DurableResults `saved`): the page as it was, the acknowledged decision overlaid and
      // its value blocked until the read arrives. A Value Disagreement is approved with the readings it shows.
      const { approved, decision } = decisionFor(value, remaining)
      values = values.map(each => each.id === value.id ? { ...value, correction: { decision } } as unknown as RetainedValue : each)
      actions.push({ key: item.key, owner: value.id, cell: false, approved })
      key = result.current.nextAfter(current, true, item.key, new Set([value.id]), undefined, before,
        new Map([[value.id, approved ? 'approved' : 'rejected']]))
    }
    const next = modelOf()
    act(() => rerender({ model: next }))
    if (actions.length > 100_000) throw new Error('the walk does not end')
  }
  return actions
}
