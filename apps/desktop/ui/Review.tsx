import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { tableCellReview } from 'extraction/table-cell-review'
import { durableRailModel, durableRailRow, partKey, valueParts, type ValuePart } from '../../studio/src/durableRailModel'
import { nextToCheck, oneByOneQueue, previousInQueue } from '../../studio/src/reviewQueue'
import { keyAction } from '../../studio/src/reviewKeys'
import DisagreementChoice from '../../studio/src/DisagreementChoice'
import { fieldWords, type RailRow, type ReviewAction, type ValueFilter } from '../../studio/src/reviewVocabulary'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { scrollWithinPane } from '../../studio/src/scrollWithinPane'
import ReviewList from '../../studio/src/ReviewList'
import ReviewRow from '../../studio/src/ReviewRow'
import ReviewFocus from '../../studio/src/ReviewFocus'
import ProposedValueChange, { type ProposedChange } from '../../studio/src/ProposedValueChange'
import ResultsHeader, { type StatusLine } from '../../studio/src/ResultsHeader'
import ReviewedValueDisplay, { type PartPick } from '../../studio/src/ui/ReviewedValueDisplay'
import { Button } from '../../studio/src/ui'
import type { JobSummary } from '../src/workspace.ts'
import type { Decision, Page } from '../src/reviews.ts'
import { evidence } from '../src/citations.ts'
import { call } from './native.ts'
import { explain, jobControls, useSession } from './session.ts'

export type Hit = ReturnType<typeof evidence>[number] & {
  key: string
  partKey?: string
  name: string
  occurrence: number
}
export type Mark = { extractionId: string; all: Hit[]; focus: boolean; target?: { hit?: Hit; navigate: boolean } }
export type ProposedCorrections = {
  key: number
  extractionId: string
  changes: ReadonlyMap<string, ProposedChange>
}
export type DisplayedSnapshot = {
  jobId: string
  version: number
  failed: boolean
}
export type PageProvenance = {
  model: string
  provider?: string
  baseUrl: string
  strategy: 'ARTICLE' | 'CATALOG'
  schemaRevisionId?: string
}

/** Resolves model/strategy/version provenance for the displayed snapshot (historical cut or live head). */
export function resolveDisplayProvenance(
  job: Pick<JobSummary, 'version' | 'inputs'>,
  page: Pick<Page, 'version'> & { provenance?: PageProvenance | null },
): { model: string; baseUrl: string; strategy: 'ARTICLE' | 'CATALOG'; version: number } {
  const provenance = page.provenance
  return {
    model: provenance?.model ?? job.inputs.target.model,
    baseUrl: provenance?.baseUrl ?? job.inputs.target.baseUrl,
    strategy: provenance?.strategy ?? job.inputs.strategy,
    version: page.version,
  }
}
export type ReviewFlushHandle = {
  flush: () => Promise<void>
  hasPending: () => boolean
  setLocked?: (locked: boolean) => void
}

type Props = {
  job: JobSummary
  mark: (m?: Mark) => void
  selection: SelectionChannel
  headerSlot?: HTMLElement | null
  controls?: ReactNode
  proposed?: ProposedCorrections | null
  visible?: boolean
  locked?: boolean
  refreshKey?: number
  onPageChange?: (page: Page | undefined) => void
  onDisplayedSnapshot?: (snapshot: DisplayedSnapshot | null) => void
  onReadOnlyChange?: (readOnly: boolean) => void
  onRegisterFlush?: (handle: ReviewFlushHandle | null) => void
  onFinalize?: () => void
}
export type Query = { version?: number; revision?: number }
export type Editing = { key: string; draft?: string } | undefined

export function isHistoricalCut(query: Query): boolean {
  return query.version !== undefined || query.revision !== undefined
}

export function visibleProposedChange(
  proposed: ProposedCorrections | null | undefined,
  context: { jobId: string; pageVersion: number; jobVersion: number; history: boolean },
  valueKey: string,
): ProposedChange | null {
  if (context.history || context.pageVersion !== context.jobVersion) return null
  if (!proposed || proposed.extractionId !== context.jobId) return null
  return proposed.changes.get(valueKey) ?? null
}

/**
 * Computes the display updates needed when a new non-empty set of chat-proposed corrections
 * arrives (ADR 0035): exits one-by-one focus mode, resets filters to `'all'`, and expands
 * any collapsed records containing proposed values so every proposed change is visible before Save.
 */
export function revealProposalDisplayState(options: {
  proposed: ProposedCorrections | null | undefined
  revealedProposalKey: number | null
  jobId: string
  pageVersion: number
  jobVersion: number
  history: boolean
  records: ReadonlyArray<{ key?: string | null; rows: ReadonlyArray<{ key: string }> }>
  closed: ReadonlySet<string>
}): {
  shouldReveal: boolean
  nextRevealedKey: number | null
  nextFocus: boolean | null
  nextFilter: ValueFilter | null
  nextClosed: Set<string> | null
} {
  const { proposed, revealedProposalKey, jobId, pageVersion, jobVersion, history, records, closed } = options
  if (
    history
    || pageVersion !== jobVersion
    || !proposed
    || proposed.extractionId !== jobId
    || proposed.changes.size === 0
    || revealedProposalKey === proposed.key
  ) {
    return {
      shouldReveal: false,
      nextRevealedKey: revealedProposalKey,
      nextFocus: null,
      nextFilter: null,
      nextClosed: null,
    }
  }
  const nextClosed = new Set(closed)
  for (const record of records) {
    if (record.key && record.rows.some(row => proposed.changes.has(row.key))) {
      nextClosed.delete(record.key)
    }
  }
  return {
    shouldReveal: true,
    nextRevealedKey: proposed.key,
    nextFocus: false,
    nextFilter: 'all',
    nextClosed,
  }
}

export function reduceEditor(state: Editing, next: { key?: string; open?: boolean; draft?: string }): Editing {
  if (next.draft !== undefined) return next.key ? { key: next.key, draft: next.draft } : undefined
  if (next.open) return next.key ? { key: next.key, draft: state?.key === next.key ? state.draft : undefined } : undefined
  return undefined
}

export const activeEdit = (editor: Editing, key: string | undefined) => !!key && editor?.key === key

export function keepLoadedPage(
  last: { query: Query; id: string; page?: Page; failed?: boolean } | undefined,
  id: string,
  query: Query,
  page?: Page,
) {
  if (page) return { query, id, page, failed: false }
  if (last?.id === id && last.query === query && last.page) return { ...last, failed: true }
  return { query, id, page: undefined, failed: true }
}
const field = 'min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 py-1 text-secondary text-ink'
const source = { exact: 'Exact citation', indirect: 'Indirect support', none: 'No evidence' }
const labels = { saveLabel: 'Save correction', undoLabel: 'Undo decision' }
const none = new Set<string>()

// Build the same rail from the saved evidence, using the local reader's exactness check once per link.
export function project(page: Page) {
  const all: Hit[] = []
  const citations = new Map<string, Hit[]>()
  const values = page.values.map(value => ({
    ...value,
    links: value.evidence.map(entry => {
      const path = entry.producer.path
      const hits = evidence({ ...value, evidence: [entry] }, path)
      const part = path.length > value.path.length ? partKey(value.id, path) : undefined
      const owner = part ?? value.id
      const name = [fieldWords(value.node.name), ...path.slice(value.path.length)
        .map(step => typeof step === 'number' ? `#${step + 1}` : fieldWords(step))].join(' › ')
      const linked: Hit[] = citations.get(owner) ?? []
      for (const citation of hits) {
        if (citation.kind === 'none') continue
        const hit = { ...citation, key: value.id, partKey: part, name, occurrence: linked.length }
        linked.push(hit)
        if (hit.boxes?.length) all.push(hit)
      }
      citations.set(owner, linked)
      return {
        resultPath: entry.producer.path, evidenceAnchorId: entry.anchorId, page: entry.producer.page,
        verbatim: hits[0].kind === 'exact',
      }
    }),
  }))
  const byId = new Map(values.map(value => [value.id, value]))
  const model = durableRailModel({ values }, null)
  // A local whole-table decision excludes cell decisions. It must not leave the cells in the queue.
  for (const row of [...model.document, ...model.records.flatMap(record => record.rows)]) {
    const value = byId.get(row.key)!
    if (!row.parts?.length) continue
    if (value.correction || !tableCellReview(value).wholeValue) row.parts = undefined
  }
  return { values, byId, model, all, citations }
}

function Citations({ hits, reveal }: { hits: Hit[]; reveal: (hit: Hit) => void }) {
  if (!hits.length) return <p className="text-compact text-ink-muted">{source.none}</p>
  return hits.map((c, i) => c.page ? <div key={i} className="space-y-1 text-secondary">
    <button type="button" className="cursor-pointer rounded text-accent underline" title={c.text}
      onClick={() => reveal(c)}>{source[c.kind]} · p. {c.page}</button>
    {c.area && <p className="text-compact text-ink-muted">Only the area is highlighted in the PDF.</p>}
    {c.excerpt && <div dir="auto" role="group" aria-label="Cited excerpt" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
      {c.excerpt.before}<mark>{c.text}</mark>{c.excerpt.after}
    </div>}
  </div> : <p key={i} className="text-compact text-ink-muted">{source[c.kind]}</p>)
}

export default function Review({ job, mark, selection, headerSlot = null, controls = null, proposed = null, visible = true, locked = false, refreshKey = 0, onPageChange, onDisplayedSnapshot, onReadOnlyChange, onRegisterFlush, onFinalize }: Props) {
  const [query, open] = useState<Query>({})
  const historicalCut = isHistoricalCut(query)
  const [attempt, retry] = useState(0)
  const [shown, show] = useState<{ query: Query; id: string; page?: Page; failed?: boolean }>()
  const [format, setFormat] = useState('csv')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [imperativeLocked, setImperativeLocked] = useState(false)
  const savingRef = useRef(false)
  const propLockedRef = useRef(locked)
  const imperativeLockedRef = useRef(false)
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null)
  const lastSaveErrorRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    propLockedRef.current = locked
  }, [locked])
  const isLocked = locked || imperativeLocked
  const { work, busy, refresh } = useSession()
  const { id, version } = job
  const wanted = query.version ?? version
  useEffect(() => {
    let current = true
    if (wanted) {
      // A newer version that fails to load leaves the page already open in place and flags the failed refresh.
      const loaded = (page?: Page) => {
        if (current) show(last => keepLoadedPage(last, id, query, page))
      }
      call<Page>('review', { id, ...query }).then(loaded, () => loaded())
    }
    return () => { current = false }
  }, [id, wanted, query, attempt, refreshKey])
  // The last page stays open while a running extraction publishes the next version: the review under it keeps its state.
  const loaded = shown?.id === id && shown.query === query
  const page = loaded ? shown.page : undefined
  const refreshFailed = Boolean(loaded && shown?.failed)
  useLayoutEffect(() => { if (!page) mark() }, [page, mark])
  useEffect(() => {
    onPageChange?.(page)
  }, [page, onPageChange])
  useEffect(() => () => { onPageChange?.(undefined) }, [onPageChange])
  useEffect(() => {
    onDisplayedSnapshot?.(page ? { jobId: id, version: page.version, failed: refreshFailed } : null)
  }, [id, page, refreshFailed, onDisplayedSnapshot])
  useEffect(() => () => { onDisplayedSnapshot?.(null) }, [onDisplayedSnapshot])
  useEffect(() => {
    if (!visible && historicalCut) open({})
  }, [visible, historicalCut])
  useEffect(() => {
    onReadOnlyChange?.(historicalCut)
  }, [historicalCut, onReadOnlyChange])
  useEffect(() => () => { onReadOnlyChange?.(false) }, [onReadOnlyChange])
  const flushReview = useCallback(async () => {
    while (inFlightSaveRef.current !== null) {
      await inFlightSaveRef.current
    }
    if (lastSaveErrorRef.current !== null) {
      throw new Error(lastSaveErrorRef.current)
    }
  }, [])
  const hasPendingReview = useCallback(
    () => inFlightSaveRef.current !== null || lastSaveErrorRef.current !== null,
    [],
  )
  const setReviewLocked = useCallback((next: boolean) => {
    imperativeLockedRef.current = next
    setImperativeLocked(next)
  }, [])
  useEffect(() => {
    onRegisterFlush?.({ flush: flushReview, hasPending: hasPendingReview, setLocked: setReviewLocked })
    return () => onRegisterFlush?.(null)
  }, [onRegisterFlush, flushReview, hasPendingReview, setReviewLocked])

  if (!version) return (
    <div data-results-panel className="flex h-full min-h-0 flex-col">
      {controls}
      <div className="space-y-2 p-3 text-secondary">
        <p>{job.state === 'running' || job.state === 'queued' ? 'Waiting for the first results…' : 'No results saved.'}</p>
        {job.error && <p className="text-danger" role="alert">{explain(job.error)}</p>}
      </div>
    </div>
  )
  if (!loaded) return (
    <div data-results-panel className="flex h-full min-h-0 flex-col">
      {controls}
      <p role="status" className="p-3 text-secondary">Opening results…</p>
    </div>
  )
  if (!page) return (
    <div data-results-panel className="flex h-full min-h-0 flex-col">
      {controls}
      <div className="space-y-2 p-3">
        <p className="text-secondary text-danger" role="alert">Could not open this version of the results.</p>
        <Button onClick={() => open({})}>Open latest</Button>
      </div>
    </div>
  )
  const pair = { id, version: page.version, revision: page.revision }
  const saveDecision = (decision?: { valueId: string; decision: Decision }): Promise<boolean> => {
    if (savingRef.current || propLockedRef.current || imperativeLockedRef.current) return Promise.resolve(false)
    savingRef.current = true
    setSaving(true)
    lastSaveErrorRef.current = null
    setSaveError(null)
    let work!: Promise<boolean>
    work = (async () => {
      try {
        const next = await call<Page>(decision ? 'decide' : 'finalize', { ...pair, ...decision })
        show(current => current === shown ? { ...shown, page: next, failed: false } : current)
        refresh?.()
        if (!decision) onFinalize?.()
        return true
      } catch (reason) {
        const message = explain(reason)
        lastSaveErrorRef.current = message
        setSaveError(message)
        return false
      } finally {
        if (inFlightSaveRef.current === work) inFlightSaveRef.current = null
        savingRef.current = false
        setSaving(false)
      }
    })()
    inFlightSaveRef.current = work
    return work
  }
  return (
    <div data-results-panel className="flex h-full min-h-0 flex-col">
      {shown.failed && <div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-3 py-2 text-compact text-danger">
        <span>Could not refresh the latest results.</span>
        <Button size="sm" disabled={saving || isLocked} onClick={() => retry(n => n + 1)}>Retry</Button>
      </div>}
      {saveError && <div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-danger-soft px-3 py-2 text-compact text-danger">
        <span className="[overflow-wrap:anywhere]">{saveError}</span>
        <Button size="sm" onClick={() => { lastSaveErrorRef.current = null; setSaveError(null) }}>Dismiss</Button>
      </div>}
      <Results job={job} mark={mark} selection={selection} page={page} open={open} history={historicalCut}
        headerSlot={headerSlot} controls={controls} proposed={historicalCut ? null : proposed} visible={visible} saving={saving} locked={isLocked} save={saveDecision} />
      <div className="flex shrink-0 gap-2 border-t border-line bg-surface px-3 py-2">
        <select aria-label="Format" className={field} value={format} onChange={event => setFormat(event.target.value)}>
          {['csv','xlsx','json'].map(f => <option value={f} key={f}>{f.toUpperCase()}</option>)}
        </select>
        <Button disabled={!!busy || saving || isLocked} variant="positive" onClick={() => work('Exporting…', async () => {
          if (await call<boolean>('export', { ...pair, format })) return 'File exported.'
        })}>Export</Button>
      </div>
    </div>
  )
}

function Results({ job, page, mark, selection, headerSlot = null, controls = null, history, open, save, proposed = null, visible = true, saving = false, locked = false }: Props & {
  page: Page
  history: boolean
  saving?: boolean
  open: (query: Query) => void
  save: (change?: { valueId: string; decision: Decision }) => Promise<boolean>
}) {
  const [details, setDetails] = useState(false)
  const [filter, setFilter] = useState<ValueFilter>('all')
  const [closed, collapse] = useState<Set<string>>(none)
  const [focus, setFocus] = useState(false)
  // The open edit, scoped to the active value/cell key so drafts cannot bleed across selection changes.
  const [editor, dispatchEdit] = useReducer(reduceEditor, undefined)
  const [priority, prioritize] = useState(true)
  const [selected, select] = useState<{ id: string; part?: string; occurrence?: number; fromPdf?: boolean }>()
  const [revealedProposal, setRevealedProposal] = useState<number | null>(null)
  const scrolledProposalRef = useRef<number | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const { values, byId, model, all, citations } = useMemo(() => project(page), [page])
  // ADR 0035: once per newly arrived proposal, exit focus mode, clear restrictive filters,
  // expand collapsed records with proposed values, and scroll the first change into view.
  const proposalReveal = revealProposalDisplayState({
    proposed,
    revealedProposalKey: revealedProposal,
    jobId: job.id,
    pageVersion: page.version,
    jobVersion: job.version,
    history,
    records: model.records,
    closed,
  })
  if (proposalReveal.shouldReveal) {
    setRevealedProposal(proposalReveal.nextRevealedKey)
    setFocus(false)
    setFilter('all')
    if (proposalReveal.nextClosed) collapse(proposalReveal.nextClosed)
  }
  useEffect(() => {
    const container = list.current
    if (
      !visible
      || revealedProposal === null
      || scrolledProposalRef.current === revealedProposal
      || !container
      || !proposed
      || history
      || page.version !== job.version
      || proposed.extractionId !== job.id
    ) return
    const first = [...container.querySelectorAll<HTMLElement>('[data-result-key]')]
      .find(element => proposed.changes.has(element.dataset.resultKey!))
    if (first) {
      scrolledProposalRef.current = revealedProposal
      scrollWithinPane(container, first)
    }
  }, [visible, revealedProposal, proposed, history, page.version, job.version, job.id])
  const queue = useMemo(() => oneByOneQueue(model, priority), [model, priority])
  const active = byId.get(selected?.id ?? '') ?? values[0]
  const action = active?.correction?.decision.action
  const cells = !!(active?.approvedCells?.length || active?.editedCells?.length)
  const original = action === 'EDITED' || !!active?.correction?.decision.choices
  const parts = useMemo(() => new Map(active && valueParts(original ? { ...active, correction: null } : active)
    .map(item => [item.key, item])), [active, original])
  const part = selected?.part ? parts.get(selected.part) : undefined
  const current = part?.key ?? active?.id
  const editing = activeEdit(editor, current)
  const edit = (next: boolean | string) => dispatchEdit(
    typeof next === 'string' ? { key: current, draft: next } : { key: current, open: next },
  )
  const hits = citations.get(current ?? '') ?? []
  const hit = hits[selected?.occurrence ?? 0] ?? hits[0]
  // Isolate an unanchored scalar too, so another value's marks cannot stand in for its source.
  // A whole table still offers its parts until the reviewer picks one.
  const scalar = !!active && (!!part || !parts.size)
  // Repeated clicks on a citation are fresh navigation requests. A focus change only repaints.
  const target = useMemo(() => scalar ? { hit, navigate: !!hit?.page && !selected?.fromPdf } : undefined,
    [scalar, hit, selected])
  useLayoutEffect(() => { mark({ extractionId: job.id, all, target, focus }) }, [all, target, focus, job.id, mark])
  useLayoutEffect(() => selection.subscribe(() => {
    const request = selection.snapshot().request
    if (!request || request.extractionId !== job.id) return
    selection.consume(request.seq)
    const clicked = citations.get(request.key)?.[Number(request.occurrenceId ?? 0)]
    if (!clicked) return
    const record = byId.get(clicked.key)!.recordId
    collapse(previous => {
      if (!previous.has(record)) return previous
      const next = new Set(previous)
      next.delete(record)
      return next
    })
    setFocus(false)
    edit(false)
    select({ id: clicked.key, part: clicked.partKey, occurrence: clicked.occurrence, fromPdf: true })
  }), [selection, job.id, citations, byId])
  useLayoutEffect(() => {
    const container = list.current
    if (!container || !selected?.fromPdf) return
    const row = [...container.querySelectorAll<HTMLElement>('[data-result-key]')]
      .find(element => element.dataset.resultKey === selected.id)
    if (!row) return
    const cell = selected.part && [...row.querySelectorAll<HTMLButtonElement>('[data-result-part-key]')]
      .find(button => button.dataset.resultPartKey === selected.part)
    scrollWithinPane(container, cell || row)
    const button = cell || row.querySelector<HTMLButtonElement>('[data-review-value]')
    button?.focus({ preventScroll: true })
  }, [selected])
  useEffect(() => { if (focus) heading.current?.focus() }, [focus, selected])

  const blocked = history || saving || locked || page.version !== job.version
  const decideWhole = !blocked && !cells && !part && (active?.processing === 'saved' || active?.processing === 'absent')
  // A save in flight locks the page (`inert`) but leaves the cells open, so a refused correction is still in its editor;
  // an active admission lock blocks starting new cell decisions while preserving any open editor draft on failure.
  const openCells = !history && !locked && page.version === job.version && (!action || cells)
  const decideCell = !blocked && openCells
  const article = job.inputs.strategy === 'ARTICLE'
  const item = queue.find(entry => entry.key === current) ?? queue.find(entry => entry.ownerKey === active?.id)
  function pick(id: string, key?: string) {
    edit(false)
    select({ id, part: key })
  }
  function go(key: string | null) {
    const to = queue.find(entry => entry.key === key)
    if (to) pick(to.ownerKey, to.key !== to.ownerKey ? to.key : undefined)
    else setFocus(false)
  }
  function next() { go(nextToCheck(queue, item?.key ?? null)) }
  function previous() { if (item) go(previousInQueue(queue, item.key)) }
  async function decide(decision: Decision) {
    if (blocked || !active) return
    if (await save({ valueId: active.id, decision })) {
      edit(false)
      if (focus && decision.action !== 'PENDING') go(nextToCheck(queue, item?.key ?? null, decision.path ? none : new Set([active.id])))
    }
  }
  function cellDecision(cell: ValuePart, decision: Decision) {
    if (decideCell && cell.reviewable) void decide({ ...decision, path: [...cell.path] })
  }
  const pickPart: PartPick | undefined = active && parts.size ? {
    valueId: active.id, parts, selected: part?.key ?? null, onPick: key => pick(active.id, key ?? undefined),
    review: {
      single: true, open: openCells, wholeApproved: action === 'APPROVED', ...labels,
      onApproval: ([cell], approved) => cellDecision(cell, { action: approved ? 'APPROVED' : 'PENDING' }),
      edit: { active: editing, draft: editing ? editor?.draft : undefined, typed: edit, start: () => edit(true), cancel: () => edit(false), save: (cell, value) => cellDecision(cell, { action: 'EDITED', value }) },
    },
  } : undefined

  function keyboard(event: KeyboardEvent) {
    if (!focus || event.defaultPrevented || event.nativeEvent.isComposing || blocked) return
    const cell = part?.reviewable && decideCell ? part : undefined
    const whole = decideWhole && active.processing === 'saved'
    const command = keyAction(event.nativeEvent, {
      readable: true, saving: false, dialog: false, drawer: details, menu: false, oneByOne: focus, editing,
      canUndo: cell ? !!cell.approved : whole && !!action,
      approvable: cell ? !cell.approved : whole && !active.disagreement,
      current: cell ? (cell.approved ? 'decided' : 'open') : whole && !action ? 'open' : 'decided',
    })
    if (!command || command === 'save-edit') return
    event.preventDefault()
    if (command === 'cancel-edit') edit(false)
    if (command === 'close-drawer') setDetails(false)
    if (command === 'leave') setFocus(false)
    if (command === 'next') next()
    if (command === 'previous') previous()
    if (command === 'edit') edit(true)
    if (command === 'reject' && whole) void decide({ action: 'REJECTED' })
    if (command === 'approve' || command === 'undo') {
      const decision = { action: command === 'approve' ? 'APPROVED' : 'PENDING' } as const
      if (cell) cellDecision(cell, decision)
      else void decide(decision)
    }
  }

  function render(base: RailRow, pinned: boolean) {
    const value = byId.get(base.key)!
    const chosen = value === active
    const row = chosen && part ? durableRailRow(value, null, part) : base
    const proposedChange = visibleProposedChange(
      proposed,
      { jobId: job.id, pageVersion: page.version, jobVersion: job.version, history },
      base.key,
    )
    const common = {
      node: value.node, pick: chosen && !original ? pickPart : undefined, locked: saving || locked,
      editing: chosen && editing && !part, canDecide: chosen && decideWhole,
      canUndoWhole: decideWhole, onUndo: () => void decide({ action: 'PENDING' }),
      onDecide: (action: ReviewAction, value?: unknown) => void decide(action === 'EDITED' ? { action, value } : { action }),
      onEdit: () => edit(true), onCancelEdit: () => edit(false), onTypedEdit: (value: unknown) => void decide({ action: 'EDITED', value }),
    }
    const detail = chosen && <>
      {focus && proposedChange && (
        <div className="rounded-md border border-line bg-surface-muted/60 px-2.5 py-2 text-secondary">
          <p className="m-0 mb-1 text-compact font-semibold text-ink">Proposed change</p>
          <ProposedValueChange node={value.node} change={proposedChange} />
        </div>
      )}
      {original && pickPart && <>
        <strong className="text-secondary">Original values</strong>
        <ReviewedValueDisplay node={value.node} value={value.modelValue} path={value.path} pick={pickPart} />
      </>}
      {row.disagreement && !editing && <DisagreementChoice key={`${value.id}:${page.revision}`}
        parts={row.disagreement} confirm="Approve readings"
        onChoose={decideWhole && !action ? choices => decide({ action: 'APPROVED', choices }) : undefined} />}
      {!part && parts.size ? <p className="text-compact text-ink-muted">Pick a part to check its source.</p> : <>
        {(original || part?.edited) && <p className="text-compact font-semibold">Source of the original reading</p>}
        <Citations hits={hits} reveal={hit => select({ id: hit.key, part: hit.partKey, occurrence: hit.occurrence })} />
      </>}
      {part && <Button variant="ghost" className="self-start" onClick={() => pick(value.id)}>Back to whole value</Button>}
      {!history && cells && !tableCellReview(value).wholeValue &&
        <p className="text-secondary">Undo the cell decisions before deciding on the whole value.</p>}
    </>
    return focus ? (
      <ReviewFocus {...common} current={row} part={part} article={article} queue={queue} valuesLeft={page.remaining}
        recordLabel={item?.record?.label ?? 'Document'} sameSnapshot blocked={none}
        order={{ priority, onToggle: () => prioritize(!priority) }} headingRef={heading}
        onNext={next} onPrevious={previous} onGo={go}>{detail}</ReviewFocus>
    ) : (
      <ReviewRow {...common} {...labels} row={row} pinned={pinned} selected={chosen} saved={history}
        proposed={proposedChange} onSelect={() => pick(row.key)}>{detail}</ReviewRow>
    )
  }
  const { running, terminal } = jobControls(job)
  const status: StatusLine = {
    mark: history ? 'saved' : job.state === 'complete' ? 'completed' : running ? 'spinner' : job.state === 'failed' ? 'failed' : 'incomplete',
    word: 'Results ' + page.version, rest: 'Decisions ' + page.revision,
    onLatest: history ? () => open({}) : undefined,
    failure: job.error ? explain(job.error) : undefined,
  }
  const displayProvenance = resolveDisplayProvenance(job, page as Page & { provenance?: PageProvenance | null })
  const finalize = !blocked && !page.finalized && !page.remaining && terminal
  const focused = focus && item && [...model.document, ...model.records.flatMap(record => record.rows)].find(row => row.key === active?.id)
  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={keyboard}>
      <ResultsHeader status={status} counts={model.counts} running={running && !history} reviewSaved={page.finalized}
        hasParts={queue.some(item => item.ownerKey !== item.key)}
        readOnlyNote={history ? 'Read-only' : undefined} chips={!focused && !!values.length} filter={filter} onFilter={setFilter}
        slot={headerSlot}
        detailsOpen={details} onDetails={() => setDetails(!details)} onShowDetails={() => setDetails(true)}
        actions={{
          list: !!focused,
          oneByOne: !focused && !history && queue.length ? { disabled: saving ? 'Saving decision…' : locked ? 'Starting extraction…' : editing ? 'Finish editing first.' : null } : null,
          saveReview: finalize && !editing ? 'Finalize review' : null,
        }}
        onList={() => setFocus(false)} onSaveReview={() => void save()}
        onOneByOne={() => { go(item?.key ?? nextToCheck(queue, null) ?? queue[0].key); setFocus(true) }} />
      {controls}
      <div ref={list} aria-label="Review values" role="region" className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto p-2 text-secondary text-ink">
        {details && <div className="mb-2 space-y-2 rounded-md border border-line bg-surface p-3 text-compact text-ink-muted">
          <div className="flex items-center justify-between gap-2 text-ink">
            <strong className="font-semibold">{displayProvenance.model}</strong>
            <span>{displayProvenance.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} · v{displayProvenance.version}</span>
          </div>
          <p className="m-0 truncate" title={displayProvenance.baseUrl}>{displayProvenance.baseUrl}</p>
          <form className="flex flex-wrap items-end gap-2 pt-1" onSubmit={event => {
            event.preventDefault()
            const fields = new FormData(event.currentTarget)
            open({ version: Number(fields.get('version')), revision: fields.get('revision') ? Number(fields.get('revision')) : undefined })
          }}>
            <label className="flex min-w-0 flex-1 flex-col gap-1">Results<input className={field} name="version" type="number" defaultValue={page.version} min={1} max={job.version} required /></label>
            <label className="flex min-w-0 flex-1 flex-col gap-1">Decisions<input className={field} name="revision" type="number" min={0} placeholder="Latest" /></label>
            <Button type="submit" disabled={saving || locked}>Open read-only</Button>
          </form>
        </div>}
        {focused ? render(focused, false) : !values.length && job.state !== 'complete' ?
          <p>No values saved yet.</p> :
          <ReviewList article={article} model={model} finding={false} filter={filter}
            selectedKey={active?.id ?? null} linkedKeys={none} selection={selection} renderRow={render}
            isOpen={record => !closed.has(record.key!)}
            onToggle={record => {
              const next = new Set(closed)
              if (!next.delete(record.key!)) next.add(record.key!)
              collapse(next)
            }} />}
      </div>
    </div>
  )
}
