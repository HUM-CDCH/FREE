import type { DurablePage, DurableCellReceipt } from 'extraction/durable-types'
import { reviewRevision } from './durableReviewMachine'
import type { RailRow } from './reviewVocabulary'

type Value = DurablePage['values'][number]
/** A result snapshot; with `feedbackVersion`, one of its decision cuts: saved whole, view only. */
export type Cut = { snapshotVersion: number; feedbackVersion?: number }
/** A confirmed write whose Decision Version a live page must observe. */
export type Receipt = { valueId: string; version: number; revision: number; feedbackVersion: number; kind?: RailRow['kind'] }

export function applyCellReceipt(page: DurablePage, receipt: DurableCellReceipt): DurablePage | null {
  if (page.extractionId !== receipt.extractionId || page.snapshotVersion !== receipt.snapshotVersion
    || page.feedbackVersion !== receipt.baseFeedbackVersion || receipt.feedbackVersion !== page.feedbackVersion + 1
    || receipt.revision !== receipt.baseRevision + 1) return null
  const value = page.values.find(item => item.id === receipt.valueId)
  if (!value || reviewRevision(value) !== receipt.baseRevision) return null
  const changed = new Set(receipt.cells.map(cell => JSON.stringify(cell.path)))
  const approvedCells = (value.approvedCells ?? []).filter(path => !changed.has(JSON.stringify(path)))
  const editedCells = (value.editedCells ?? []).filter(edit => !changed.has(JSON.stringify(edit.path)))
  for (const cell of receipt.cells) {
    if (cell.state === 'approved') approvedCells.push(cell.path)
    if (cell.state === 'edited') editedCells.push({ path: cell.path, value: cell.value })
  }
  const previous = value.correction?.decision
  const decision = { ...(previous?.action === 'APPROVED' ? previous : { evidence: [], included: false }),
    action: receipt.action, snapshotVersion: receipt.snapshotVersion, expectedRevision: receipt.baseRevision,
    approvedCells, editedCells }
  const correction = { id: receipt.id, valueId: value.id, revision: receipt.revision,
    feedbackVersion: receipt.feedbackVersion, included: receipt.included, decision }
  const updated = { ...value, correction, historicalCorrection: null, correctionCompatibility: 'compatible' as const,
    reviewRevision: receipt.revision, approvedCells, editedCells }
  const newlyApproved = Number(receipt.action === 'APPROVED') - Number(previous?.action === 'APPROVED')
  const counts = page.reviewCounts
  return { ...page, values: page.values.map(item => item.id === value.id ? updated : item),
    feedbackVersion: receipt.feedbackVersion, finalization: null, review: receipt.review,
    reviewCounts: { ...counts, approved: counts.approved + newlyApproved, toCheck: counts.toCheck - newlyApproved } }
}
/** What Results shows: one owner for the opened cut, the saves not read yet and the open review. */
export type ResultsState = {
  /** The cut opened explicitly, with its read (null until a linked cut is read); null follows the latest read. */
  cut: (Cut & { page: DurablePage | null }) | null
  /** The newest save per value. The shown read filters them (`resultsView`); none is ever removed. */
  receipts: ReadonlyMap<string, Receipt>
  /** The open review's own copy of its value, its result and Decision Version, and where it was opened. */
  review: { value: Value; version: number; feedbackVersion: number; opened: 'latest' | 'cut' | 'decision' } | null
}
export type ResultsEvent =
  /** History's Open or the linked cut, once read: a pending or failed read changes nothing. */
  | { type: 'cut-opened'; cut: Cut; page: DurablePage }
  /** The opened result read again, to follow its live decisions. */
  | { type: 'cut-read'; page: DurablePage }
  | { type: 'latest-shown' }
  | { type: 'review-opened'; value: Value; version: number; feedbackVersion: number }
  | { type: 'review-closed' }
  /** An assessment that arrived for the open value: kept when later reads omit it or the results move on. */
  | { type: 'review-checked'; check: Value['check'] }
  | { type: 'saved'; receipt: Receipt; cell?: DurableCellReceipt }

export const initialResults = (cut: Cut | null): ResultsState => ({ cut: cut && { ...cut, page: null }, receipts: new Map(), review: null })

export function resultsReducer(state: ResultsState, event: ResultsEvent): ResultsState {
  switch (event.type) {
    case 'cut-opened': return { ...state, cut: { ...event.cut, page: event.page } }
    case 'cut-read': {
      const cut = state.cut
      return cut?.page && cut.feedbackVersion === undefined && cut.snapshotVersion === event.page.snapshotVersion
        && event.page.feedbackVersion >= cut.page.feedbackVersion ? { ...state, cut: { ...cut, page: event.page } } : state
    }
    // A review opened on a decision cut belongs to that cut.
    case 'latest-shown': return { ...state, cut: null, review: state.review?.opened === 'decision' ? null : state.review }
    case 'review-opened': {
      const opened = !state.cut ? 'latest' : state.cut.feedbackVersion === undefined ? 'cut' : 'decision'
      const next = { value: event.value, version: event.version, feedbackVersion: event.feedbackVersion }
      return { ...state, review: { ...next, opened } }
    }
    case 'review-closed': return state.review ? { ...state, review: null } : state
    case 'review-checked': return state.review ? { ...state, review: { ...state.review, value: { ...state.review.value, check: event.check } } } : state
    case 'saved': {
      const { receipt, cell } = event
      if ((state.receipts.get(receipt.valueId)?.revision ?? -1) > receipt.revision) return state
      const cut = state.cut
      const patched = cell && cut?.page && cut.feedbackVersion === undefined && applyCellReceipt(cut.page, cell)
      return { ...state, receipts: new Map(state.receipts).set(receipt.valueId, receipt),
        cut: patched && cut ? { ...cut, page: patched } : cut }
    }
  }
}

/** A read holds a save once its Decision Version is at or past the save's and it shows no older revision of the value;
 *  a value the read lacks cannot hold a save back. */
const observes = (read: DurablePage, receipt: Receipt) => read.feedbackVersion >= receipt.feedbackVersion
  && !read.values.some(value => value.id === receipt.valueId && reviewRevision(value) < receipt.revision)

/** The page is one complete decision cut, from a read or a compatible committed delta. */
export function resultsView(state: ResultsState, latestPage: DurablePage | null) {
  const read = state.cut ? state.cut.page : latestPage
  const historical = Boolean(read) && state.cut?.feedbackVersion !== undefined
  // A decision cut is saved whole and never changes: no save is pending on it.
  const pending = read && !historical ? [...state.receipts.values()].filter(receipt => !observes(read, receipt)) : []
  const page = read
  const older = (receipt: Receipt) => !page!.values.some(value => value.id === receipt.valueId && reviewRevision(value) >= receipt.revision)
  /** Values whose saved revision the page does not show yet: opening one would start from an older revision. */
  const blocked: ReadonlySet<string> = new Set(pending.filter(older).map(receipt => receipt.valueId))
  /** Whole-value decisions saved on this result and not read yet: the review order already counts them. */
  const confirmed: ReadonlyMap<string, RailRow['kind']> = new Map(pending.flatMap(receipt => receipt.kind && receipt.version === read!.snapshotVersion
    && older(receipt) && page!.values.some(value => value.id === receipt.valueId) ? [[receipt.valueId, receipt.kind] as const] : []))
  const open = state.review
  const shown = open && page?.snapshotVersion === open.version ? page.values.find(value => value.id === open.value.id) : undefined
  const current = shown && open && reviewRevision(shown) >= reviewRevision(open.value) ? shown : open?.value
  const review = open && current && {
    ...open,
    // A newer revision read for the open value (another view saved it) replaces the review's copy.
    value: current.check || !open.value.check ? current : { ...current, check: open.value.check },
    /** The review's result is not the one shown: it stays open with its draft, and saves nothing. A review opened on
     *  the latest results stays at home while they move on. */
    foreign: Boolean(read) && read!.snapshotVersion !== open.version && !(open.opened === 'latest' && !state.cut),
  }
  return { read, page, historical, pending, settled: pending.length === 0, blocked, confirmed, review }
}
