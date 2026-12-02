import type { DurablePage } from 'extraction/durable-types'
import { reviewRevision } from './durableReviewMachine'
import type { RailRow } from './reviewVocabulary'

type Value = DurablePage['values'][number]
/** A result snapshot; with `feedbackVersion`, one of its decision cuts: saved whole, view only. */
export type Cut = { snapshotVersion: number; feedbackVersion?: number }
/** A save the shown read has yet to hold. A cell save carries the value as re-read after it (`value`), which stands in
 *  the page until then; a whole-value save carries its decision (`kind`). `version` is the result it was saved on. */
export type Receipt = { valueId: string; version: number; revision: number; feedbackVersion: number; value?: Value; kind?: RailRow['kind'] }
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
  | { type: 'saved'; receipt: Receipt }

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
      const next = { value: event.value, version: event.version, feedbackVersion: event.feedbackVersion }, open = state.review
      // The value already open on this result stays, with what a cell save re-read for it and the page has yet to show.
      const kept = open && open.value.id === next.value.id && open.version === next.version
        && (open.feedbackVersion === next.feedbackVersion || opened !== 'decision' && open.feedbackVersion > next.feedbackVersion)
      return { ...state, review: kept ? { ...open, opened } : { ...next, opened } }
    }
    case 'review-closed': return state.review ? { ...state, review: null } : state
    case 'review-checked': return state.review ? { ...state, review: { ...state.review, value: { ...state.review.value, check: event.check } } } : state
    case 'saved': {
      const { receipt } = event, review = state.review
      // Two saves of one value can answer out of order: the later revision is the one to wait for.
      if ((state.receipts.get(receipt.valueId)?.revision ?? -1) > receipt.revision) return state
      return { ...state, receipts: new Map(state.receipts).set(receipt.valueId, receipt),
        // The review of that value on that result takes the re-read value; one opened on a decision cut shows its cut.
        review: receipt.value && review?.value.id === receipt.valueId && review.version === receipt.version && review.opened !== 'decision'
          ? { ...review, value: receipt.value, feedbackVersion: receipt.feedbackVersion } : review }
    }
  }
}

/** A read holds a save once its Decision Version is at or past the save's and it shows no older revision of the value;
 *  a value the read lacks cannot hold a save back. */
const observes = (read: DurablePage, receipt: Receipt) => read.feedbackVersion >= receipt.feedbackVersion
  && !read.values.some(value => value.id === receipt.valueId && reviewRevision(value) < receipt.revision)

/** Everything shown, derived from the state and the reader's latest read. `read` is always one server response: values,
 *  Decision Version and counts together. Export and Mark as reviewed use it, and only once `settled`. */
export function resultsView(state: ResultsState, latestPage: DurablePage | null) {
  const read = state.cut ? state.cut.page : latestPage
  const historical = Boolean(read) && state.cut?.feedbackVersion !== undefined
  // A decision cut is saved whole and never changes: no save is pending on it.
  const pending = read && !historical ? [...state.receipts.values()].filter(receipt => !observes(read, receipt)) : []
  // For display only: a cell save's re-read value stands in for the older revision read, never for a newer one.
  const ahead = pending.filter(receipt => receipt.value && receipt.version === read!.snapshotVersion)
  const page = read && ahead.length ? { ...read, values: read.values.map(value =>
    ahead.find(receipt => receipt.valueId === value.id && reviewRevision(value) < receipt.revision)?.value ?? value) } : read
  const older = (receipt: Receipt) => !page!.values.some(value => value.id === receipt.valueId && reviewRevision(value) >= receipt.revision)
  /** Values whose saved revision the page does not show yet: opening one would start from an older revision. */
  const blocked: ReadonlySet<string> = new Set(pending.filter(older).map(receipt => receipt.valueId))
  /** Whole-value decisions saved on this result and not read yet: the review order already counts them. */
  const confirmed: ReadonlyMap<string, RailRow['kind']> = new Map(pending.flatMap(receipt => receipt.kind && receipt.version === read!.snapshotVersion
    && older(receipt) && page!.values.some(value => value.id === receipt.valueId) ? [[receipt.valueId, receipt.kind] as const] : []))
  const open = state.review
  const shown = open && page?.snapshotVersion === open.version ? page.values.find(value => value.id === open.value.id) : undefined
  const review = open && {
    ...open,
    // A newer revision read for the open value (another view saved it) replaces the review's copy.
    value: shown && reviewRevision(shown) > reviewRevision(open.value) ? shown : open.value,
    /** The review's result is not the one shown: it stays open with its draft, and saves nothing. A review opened on
     *  the latest results stays at home while they move on. */
    foreign: Boolean(read) && read!.snapshotVersion !== open.version && !(open.opened === 'latest' && !state.cut),
  }
  return { read, page, historical, pending, settled: pending.length === 0, blocked, confirmed, review }
}
