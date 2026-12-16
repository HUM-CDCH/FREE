import DisagreementChoice from './DisagreementChoice'
import type { ReactNode, Ref } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { type ReviewAction, fieldWords, itemCount, rowText, stateLabel, reviewedValueSummary, supportNote, type RailRow } from './reviewVocabulary'
import { assessmentNotes } from './reviewQueue'
import {
  ApprovedGlyph, ContestedGlyph, DoubtGlyph, EditedGlyph, EvidenceGlyph, MissingGlyph, NextGlyph, NotReviewableGlyph,
  PreviousGlyph, RejectedGlyph, SpinnerGlyph, ToCheckGlyph, UndoGlyph,
} from './ui/icons'
import { Button, Pill } from './ui'
import ReviewedValueEditor from './ui/ReviewedValueEditor'
import ReviewedValueDisplay, { type PartPick } from './ui/ReviewedValueDisplay'
import ProposedValueChange, { type ProposedChange } from './ProposedValueChange'

export function RowGlyph({ row }: { row: RailRow }) {
  switch (row.kind) {
    case 'to-check': return <ToCheckGlyph />
    case 'approved': return <ApprovedGlyph />
    case 'edited': return <EditedGlyph />
    case 'rejected': return <RejectedGlyph />
    case 'missing': return <MissingGlyph />
    case 'contested': return <ContestedGlyph />
    case 'checking': return <SpinnerGlyph className="size-3.5 text-ink-faint" />
    case 'reading': case 'queued': return <span className="size-4" />
    default: return <NotReviewableGlyph />
  }
}

const chipStyles = {
  link: 'border-transparent bg-ev-ghost text-ink',
  rule: 'border-dotted border-ev bg-ev-ghost text-ink',
  doubtful: 'border-dashed border-ev bg-ev-ghost text-ink',
  neutral: 'border-transparent bg-surface-muted text-ink-muted',
} as const

const grid = 'grid w-full grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-x-2 rounded-md px-2 py-1.5 text-left'

/** A row while the run reads: the review row's height, a placeholder or a muted candidate (also the text a call has
 *  written so far), never a value. */
function ProgressRow({ row, onPreview }: { row: RailRow; onPreview?: (() => void) | undefined }) {
  const streamed = row.kind === 'reading' && row.value !== null && row.value !== ''
  return (
    <div className={`${grid} animate-fadeup`}>
      <span className="flex h-4.5 items-center"><RowGlyph row={row} /><span className="sr-only">{stateLabel(row)}</span></span>
      <span className="min-w-0">
        <span className="block truncate text-compact text-ink-faint first-letter:uppercase">{fieldWords(row.name)}</span>
        {row.kind === 'checking' || streamed
          ? <span className="line-clamp-2 text-content font-medium text-ink-faint italic [overflow-wrap:anywhere]">{streamed ? reviewedValueSummary(null, row.value) : rowText(row)}</span>
          : <span role="img" aria-label={row.kind === 'reading' ? 'Reading' : 'Queued'} className="mt-1 block h-3 w-24 rounded-sm bg-line motion-safe:animate-pulse" />}
      </span>
      {onPreview ? <Button aria-label={`Preview source for ${row.name}`} onClick={onPreview}>Preview source</Button>
        : row.kind === 'checking' || row.chip ? <span className="h-5.5 text-compact font-medium text-ink-muted">{row.chip?.text ?? 'checking'}</span> : <span />}
    </div>
  )
}

export type OccurrenceControl = {
  current: number
  total: number
  onPrevious: () => void
  onNext: () => void
}

export function OccurrenceNav({ current, total, onPrevious, onNext }: OccurrenceControl) {
  if (total < 2) return null
  return (
    <div role="group" aria-label="Occurrences in the document" className="-ml-2 inline-flex items-center">
      <button
        type="button"
        aria-label="Previous occurrence"
        onClick={onPrevious}
        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-control text-ink-muted outline-none transition-colors hover:bg-surface-muted hover:text-ink"
      >
        <PreviousGlyph />
      </button>
      <span aria-live="polite" className="px-1 text-compact tabular-nums text-ink-muted">
        {current} of {total}
      </span>
      <button
        type="button"
        aria-label="Next occurrence"
        onClick={onNext}
        className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-control text-ink-muted outline-none transition-colors hover:bg-surface-muted hover:text-ink"
      >
        <NextGlyph />
      </button>
    </div>
  )
}

export type ReviewRowProps = {
  row: RailRow
  selected: boolean
  pinned: boolean
  rowRef?: Ref<HTMLButtonElement>
  onSelect: () => void
  onPreview?: (() => void) | undefined
  /** Decisions are open here: not saved, not saving, not a read-only attempt. */
  canDecide: boolean
  saved: boolean
  /** Information about the selected source or part, before the decision. */
  children?: ReactNode
  saveLabel?: string
  undoLabel?: string
  editing: boolean
  node: SchemaNode | null
  onDecide: (action: ReviewAction, value?: unknown) => void
  onChoose?: (choices: { path: string[]; value: unknown }[]) => void
  onEdit: () => void
  onCancelEdit: () => void
  onUndo: () => void
  onTypedEdit?: (value: unknown) => void
  /** Offered beside Save and Cancel while the value is edited, on their line. */
  editAside?: ReactNode
  /** The open value's parts, each pickable to show only its Evidence. */
  pick?: PartPick
  canApproveWhole?: boolean
  canUndoWhole?: boolean
  /** A decision is saving or the review is a saved one: the row and its edit wait, picking a part never does. */
  locked?: boolean
  /** A locked row that can still be closed: its review belongs to results that are not the ones shown. */
  closable?: boolean
  /** The change the chat proposes to this value, shown in place of the value until saved or discarded (ADR 0035). */
  proposed?: ProposedChange | null
  /** Cycling between repeated occurrences in the document when N >= 2. */
  occurrence?: OccurrenceControl
}

/** One value, and when selected its expansion: one tinted surface, no card. */
export default function ReviewRow({ row, selected, pinned, rowRef, onSelect, onPreview, canDecide, saved, editing, node,
  onDecide, onChoose, onEdit, onCancelEdit, onUndo, onTypedEdit, editAside, pick, canApproveWhole = true, canUndoWhole = true, locked = false, closable = false, proposed = null, occurrence, children, saveLabel, undoLabel }: ReviewRowProps) {
  if (row.kind === 'reading' || row.kind === 'checking' || row.kind === 'queued') return <ProgressRow row={row} onPreview={onPreview} />
  const expansionId = `expansion-${row.key}`
  const reviewable = row.retained?.reviewable ?? false
  const fillable = row.retained?.fillable ?? false
  const linked = (reviewable || fillable) && row.link !== null
  const decided = row.kind === 'approved' || row.kind === 'edited' || row.kind === 'rejected'
  const style = row.chip?.style ?? 'neutral'
  const support = supportNote(row)
  const earlySample = row.kind === 'to-check' && !row.reason && Boolean(row.early)
  const composite = row.value !== null && typeof row.value === 'object'
  const editorId = `editor-${row.key}`
  const chip = row.chip && (
    <span className={`inline-flex h-5.5 items-center gap-1 rounded border px-1.5 text-compact whitespace-nowrap ${chipStyles[style]}`}>
      {row.link && <EvidenceGlyph />}{row.chip.text}
    </span>
  )
  const caveatPill = !selected && row.caveatPill ? (
    <Pill
      size="overline"
      tone={row.caveatPill.tone}
      className="whitespace-nowrap @max-[290px]:col-span-2 @max-[290px]:col-start-2 @max-[290px]:row-start-2 @max-[290px]:mt-1 @max-[290px]:justify-self-start"
    >
      {row.caveatPill.text}
    </Pill>
  ) : null
  return (
    <div className={`@container rounded-md ${selected ? 'bg-accent-ghost shadow-[inset_2px_0_0_var(--color-accent)]' : ''}`}>
      <button ref={rowRef} type="button" data-review-value={row.key} disabled={locked && !closable} aria-expanded={selected} aria-controls={expansionId} onClick={onSelect}
        aria-label={`${stateLabel(row)} ${fieldWords(row.name)} ${rowText(row)}${row.chip ? ` ${row.chip.text}` : ''}${!selected && row.kind === 'to-check' && row.reason ? `, ${row.reason}` : ''}${!selected && earlySample ? ', From the rest of the document' : ''}${row.place ? `, ${row.place}` : ''}${pinned ? ', outside the current filter' : ''}${row.changed ? ', changed after you reviewed it' : ''}${proposed ? ', change proposed in the chat' : ''}`}
        className={`${grid} min-h-7.5 cursor-pointer outline-none animate-fadeup`}>
        <span className="flex h-4.5 items-center"><RowGlyph row={row} /><span className="sr-only">{stateLabel(row)}</span></span>
        <span className="min-w-0">
          {/* The colour key: a linked value's swatch is the colour of its marks on the page. The open row shows its
              name and value whole, so nothing is left to a tooltip. */}
          <span className="flex items-baseline gap-1.5 text-compact text-ink-faint">
            {row.link && <span aria-hidden="true" className="size-2 shrink-0 rounded-sm bg-ev" />}
            {row.place && <span className="shrink-0">{row.place} ·</span>}
            <span className={`min-w-0 first-letter:uppercase ${selected ? '[overflow-wrap:anywhere]' : 'truncate'}`}>{fieldWords(row.name)}</span>
            {itemCount(row.value) && <span className="shrink-0">· {itemCount(row.value)}</span>}
          </span>
          {/* A list or group shows its contents here; opened, they are laid out in full below instead. */}
          {proposed ? <ProposedValueChange node={node} change={proposed} /> : !(editing || selected && composite) && (
            <span className={`text-content font-medium text-ink [overflow-wrap:anywhere] ${selected ? 'block' : 'line-clamp-2'}`}>{composite ? reviewedValueSummary(node, row.value) : rowText(row)}</span>
          )}
          {pinned && <span className="block text-compact text-ink-muted italic">outside the current filter</span>}
          {row.changed && <span className="block text-compact text-stale-ink">Changed since you checked it, please check again</span>}
        </span>
        {(chip || caveatPill) && (
          <span className={`flex flex-col items-end gap-1 ${caveatPill ? '@max-[290px]:contents' : ''}`}>
            {chip && (caveatPill ? <span className="@max-[290px]:col-start-3 @max-[290px]:row-start-1 @max-[290px]:justify-self-end">{chip}</span> : chip)}
            {caveatPill}
          </span>
        )}
      </button>
      {selected && (
        <div id={expansionId} className="flex flex-col gap-2 pr-2 pb-2.5 pl-8.5">
          {/* The field stands where the value was shown, in its type and as wide (the unseen chip keeps its column), so
              opening it moves nothing: the margins take back the row's padding, taller beside a chip, and the gap
              under the field. Save and Cancel take the decision's place below. */}
          {editing && (
            <div className={`-mb-0.5 flex gap-x-2 ${chip ? '-mt-2.5' : '-mt-1.5'}`}>
              <fieldset disabled={locked} className="m-0 min-w-0 flex-1 border-0 p-0">
                <ReviewedValueEditor formId={editorId} node={node} initial={row.value} onCancel={onCancelEdit} onTypedSave={onTypedEdit}
                  fieldClass="-mx-1.5 -my-0.5 rounded-md px-1.5 py-0.5 text-content font-medium" onSave={(value) => onDecide('EDITED', value)} />
              </fieldset>
              {chip && <span aria-hidden="true" className="invisible h-0 shrink-0 overflow-hidden">{chip}</span>}
            </div>
          )}
          {!editing && row.value !== null && typeof row.value === 'object' && <ReviewedValueDisplay node={node} value={row.value} path={row.resultPath} pick={pick} />}
          {row.kind === 'edited' && !fillable && <p className="m-0 text-secondary text-ink-muted [overflow-wrap:anywhere]">Original: <s>{rowText({value: row.extracted, disagreement: row.disagreement})}</s></p>}
          {linked && row.doubt && <p className="m-0 flex items-start gap-1.5 text-secondary text-ink"><DoubtGlyph /><span>{row.doubt}</span></p>}
          {support && <p className="m-0 flex items-start gap-1.5 text-secondary text-ink"><DoubtGlyph /><span>{support.text}</span></p>}
          {row.kind === 'to-check' && assessmentNotes(row).map(reason =>
            <p key={reason.text} className="m-0 text-secondary text-ink"><b>{reason.text}.</b> {reason.advice}</p>)}
          {earlySample && (
            <p className="m-0 rounded-md border border-line px-2.5 py-1.5 text-compact text-ink-muted">
              <b className="font-semibold text-ink">From the rest of the document.</b> Nothing unusual here. A few come early so you can see how the rest reads.
            </p>
          )}
          {!linked && row.evidence && (
            <>
              <p className="m-0 text-compact font-semibold text-ink">{row.evidence.label}</p>
              <p className="m-0 text-secondary text-ink">{row.evidence.detail}</p>
              {!reviewable && !fillable && <p className="m-0 text-secondary text-ink-muted">Not reviewed, exported as extracted.</p>}
            </>
          )}
          {row.retained?.attribution && <p className="m-0 text-compact text-ink-muted">{row.retained.attribution}</p>}
          {occurrence && <OccurrenceNav {...occurrence} />}
          {children}
          {!editing && canDecide && row.kind === 'to-check' && row.disagreement && onChoose && <DisagreementChoice parts={row.disagreement} onChoose={onChoose}/>}
          {editing ? (
            <fieldset disabled={locked} className="m-0 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-0 p-0">
              <div className="inline-flex h-7.5 shrink-0 overflow-hidden rounded-md border border-line bg-surface">
                <button type="submit" form={editorId} title={node?.type === 'array' || node?.type === 'object' ? undefined : 'Enter'} className="inline-flex cursor-pointer items-center gap-1.5 px-2.5 text-compact font-semibold text-ink hover:bg-surface-muted">
                  <ApprovedGlyph />{saveLabel ?? (fillable ? 'Save value' : 'Save edit')}</button>
                <button type="button" title="Esc" onClick={onCancelEdit} className="inline-flex cursor-pointer items-center border-l border-line px-2.5 text-compact font-semibold text-ink hover:bg-surface-muted">Cancel</button>
              </div>
              {editAside}
            </fieldset>
          ) : row.kind === 'missing' && fillable && canDecide ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={onEdit} aria-label={`Fill in ${fieldWords(row.name)}`}><EditedGlyph />Fill in</Button>
            </div>
          ) : row.kind === 'to-check' && canDecide ? (
            <div className="flex flex-wrap items-center gap-2">
              <div role="group" aria-label={`Decision for ${fieldWords(row.name)}`} className="inline-flex h-7.5 overflow-hidden rounded-md border border-line bg-surface">
                {canApproveWhole && !row.disagreement && <button type="button" onClick={() => onDecide('APPROVED')} className="inline-flex cursor-pointer items-center gap-1.5 px-2.5 text-compact font-semibold text-ink hover:bg-surface-muted">
                  <ApprovedGlyph />{pick?.parts.size ? 'Approve value' : 'Approve'}</button>}
                <button type="button" onClick={onEdit} className="inline-flex cursor-pointer items-center gap-1.5 border-l border-line px-2.5 text-compact font-semibold text-ink hover:bg-surface-muted">
                  <EditedGlyph />Edit</button>
                <button type="button" onClick={() => onDecide('REJECTED')} className="inline-flex cursor-pointer items-center gap-1.5 border-l border-line px-2.5 text-compact font-semibold text-ink hover:bg-surface-muted">
                  <RejectedGlyph />Reject</button>
              </div>
            </div>
          ) : decided && saved ? (
            <p className="m-0 text-secondary font-semibold text-ink">{stateLabel(row)} · saved</p>
          ) : decided && canDecide ? (
            <div className="flex items-center gap-2">
              <span className="text-secondary font-semibold text-ink">{stateLabel(row)}</span>
              {canUndoWhole && <Button variant="ghost" onClick={onUndo}><UndoGlyph />{undoLabel ?? 'Undo'}</Button>}
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
