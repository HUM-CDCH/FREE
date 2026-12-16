import { useId, useState, type ReactNode } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { partKey, type ValuePart } from '../durableRailModel'
import { PART_STATE_WORD, editable, partState, type PartState, type PartsReview } from '../partReview'
import { shownValue } from '../reviewVocabulary'
import Button from './Button'
import { ApprovedGlyph, DoubtGlyph, EditedGlyph, UndoGlyph } from './icons'
import ReviewedValueEditor from './ReviewedValueEditor'

/** Picking a part of the shown value: each scalar is a button naming its part (`partKey` of `valueId` and its path).
 *  With `review`, each part also shows its state and the picked one can be approved or edited on its own; picking it
 *  again opens its editor, or unpicks it (the whole value is chosen) when it cannot be edited. */
export type PartPick = { valueId: string; selected: string | null; parts: ReadonlyMap<string, ValuePart>; onPick: (key: string | null) => void; review?: PartsReview }
type Path = readonly (string | number)[]

const stateOf = (pick: PartPick, part: ValuePart | undefined): PartState | null =>
  part?.reviewable && pick.review ? partState(part, pick.review.wholeApproved, pick.review.document) : null
// Never colour alone: a glyph or a dashed border, and the state in the accessible name.
const stateClass: Record<PartState, string> = {
  'to-check': 'bg-stale-soft text-stale-ink', approved: 'bg-green-soft text-ink', edited: 'bg-accent-soft text-ink',
  unread: '', unrecorded: '' }
const header = 'border border-line px-2 py-1 font-semibold'
/** More rows than this and a picked cell shows only its own row. */
const LONG_TABLE = 5
const on = (lit: boolean) => lit ? 'bg-ev-soft text-ink' : 'bg-surface-muted'
const fieldOf = (item: unknown, name: string) => item && typeof item === 'object' ? (item as Record<string, unknown>)[name] : null
const within = (path: Path, at: Path | undefined) => at && path.every((step, index) => at[index] === step) ? at : undefined
/** The cells under `path` (the whole value, or one row) that can still be approved. */
const approvable = (pick: PartPick | undefined, path: Path) => pick?.review?.open && !pick.review.single
  ? [...pick.parts.values()].filter(part => part.reviewable && !part.approved && within(path, part.path)) : []
// shortcut: counted characters stand in for the rail's measured width; measure the container if the rail becomes resizable.
const fitsRail = (columns: readonly SchemaNode[], rows: readonly unknown[]) => columns.reduce((width, column) => width + rows.reduce<number>(
  (widest, row) => { const cell = fieldOf(row, column.name); return Math.max(widest, cell !== null && typeof cell === 'object' ? Infinity : shownValue(cell).length) },
  column.name.length), 0) <= 40

// The long tables asked to show all their rows, by value and place. Every saved decision remounts the review: without
// this the table would fold back to one row under the reviewer's hand.
// shortcut: remembered until the page is left; keep it in the review's own state if closing a value must forget it.
const unfolded = new Set<string>()

const Kbd = ({ children }: { children: string }) =>
  <kbd aria-hidden="true" className="rounded border border-current/30 px-1 font-mono text-compact font-normal opacity-80">{children}</kbd>

// Small joined buttons, as the whole value's decision in the rail: they fit a label's line and a table's bar.
const segments = 'inline-flex h-6 shrink-0 overflow-hidden rounded-md border border-line bg-surface'
const segment = 'inline-flex cursor-pointer items-center gap-1 px-2 text-compact font-semibold whitespace-nowrap text-ink hover:bg-surface-muted [&:not(:first-child)]:border-l [&:not(:first-child)]:border-line'
const said = 'min-w-0 truncate text-compact'

/** Closes the picked cell's editor: the keyboard is back on the cell (one by one keeps it on the card's heading). */
const cancelEdit = (pick: PartPick, part: ValuePart) => {
  pick.review!.edit!.cancel()
  if (!pick.review!.advance) setTimeout(() => [...document.querySelectorAll<HTMLElement>('[data-result-part-key]')].find(cell => cell.dataset.resultPartKey === part.key)?.focus())
}

/** The picked cell's field; its decision draws Save and Cancel (`formId`). The value the model read is refused at the
 *  field: approving says that, and undoing an edit restores it. */
function CellEditor({ pick, part, node, ...field }: { pick: PartPick; part: ValuePart; node: SchemaNode | null; formId: string; lead?: ReactNode; fieldClass?: string }) {
  const read = part.edited ? part.extracted : part.value
  const edit = pick.review!.edit!
  return <div className="min-w-0 flex-1">
    <ReviewedValueEditor key={JSON.stringify([part.key, part.value])} {...field} node={node} initial={edit.draft ?? part.value}
      check={value => value === read ? `Same as the extracted value. ${part.edited ? 'Undo the edit' : 'Approve the cell'} instead.` : null}
      onDraft={edit.typed} onSave={value => edit.save(part, value)} onCancel={() => cancelEdit(pick, part)} />
    <p className="m-0 break-words text-compact text-ink-muted">Saved value: {shownValue(part.value)}</p>
  </div>
}

/** The picked cell's own decision, where the cell is and in room that is already there, so picking a cell moves
 *  nothing: on the cell's label line in a card (`formId`: the cell itself is then the editor's field), or in the bar
 *  under a compact table, which also holds the field. Save and Cancel take the decision's place. */
function CellDecision({ pick, part, node, formId }: { pick: PartPick; part: ValuePart; node: SchemaNode | null; formId?: string }) {
  const ownId = useId(), form = formId ?? ownId
  const review = pick.review, state = stateOf(pick, part), edit = review?.edit
  if (!review || !state) return null
  return <div role="group" aria-label={`Decision for ${part.name}`} className={`flex min-w-0 items-center gap-2 ${formId ? 'justify-end' : 'flex-1'}`}>
    {/* The bar names its cell by row and column, as a table does. */}
    {!formId && <span className={`${said} max-w-[40%] shrink-0 font-mono text-ink-muted`} title={part.name}>#{Number(part.path.at(-2)) + 1} › {part.path.at(-1)}</span>}
    {/* A cell approved meanwhile (another view) is undone before its retained draft can be saved (`editable`). */}
    {edit?.active && editable(part) ? <>
      {!formId && <CellEditor pick={pick} part={part} node={node} formId={form} />}
      <span className={segments}>
        <button type="submit" form={form} title="Enter" aria-label={review.saveLabel} className={segment}><ApprovedGlyph />Save{review.advance && <> and next <Kbd>↵</Kbd></>}</button>
        <button type="button" title="Esc" className={segment} onClick={() => cancelEdit(pick, part)}>Cancel</button>
      </span>
    </> : state === 'approved' || state === 'edited' ? <>
      <span className={`${said} shrink-0 font-semibold text-ink`}>{PART_STATE_WORD[state]}</span>
      {state === 'edited' && <span className={`${said} text-ink-muted`} title={shownValue(part.extracted)}>Original: <s>{shownValue(part.extracted)}</s></span>}
      {review.open && <span className={segments}>
        <button type="button" className={segment} aria-label={review.undoLabel} onClick={() => review.onApproval([part], false)}><UndoGlyph />{state === 'edited' ? 'Undo edit' : 'Undo approval'}</button>
      </span>}
    </> : review.open ? <>
      {state === 'unrecorded' && <span className={`${said} text-ink-muted`} title={PART_STATE_WORD[state]}>{PART_STATE_WORD[state]}</span>}
      <span className={segments}>
        <button type="button" title="Approves only this cell" className={segment} onClick={() => review.onApproval([part], true)}><ApprovedGlyph />Approve{review.advance && <> and next <Kbd>A</Kbd></>}</button>
        {edit && <button type="button" className={segment} onClick={edit.start}><EditedGlyph />Edit{review.advance && <> <Kbd>E</Kbd></>}</button>}
      </span>
    </> : <span className={`${said} text-ink-muted`}>{PART_STATE_WORD[state]}</span>}
  </div>
}

function Fields({ columns, item, path, pick }: { columns: readonly SchemaNode[]; item: unknown; path: Path; pick?: PartPick }) {
  const formId = useId()
  return <dl className="m-0 space-y-2 text-content text-ink">
    {columns.map(child => {
      const key = pick ? partKey(pick.valueId, [...path, child.name]) : null, part = key ? pick!.parts.get(key) : undefined
      // The picked cell's decision stands at the end of its label's line, no taller than the line and reaching into the
      // gap above it: picking a cell moves nothing. `contents` lets it share the label's row from inside the `dd`.
      return <div key={child.id} className="grid grid-cols-[minmax(0,1fr)_fit-content(85%)] gap-x-2">
        <dt className="truncate font-mono text-compact text-ink-muted" title={child.name}>{child.name}</dt>
        <dd className="contents">
          {part && pick!.selected === key && <div className="flex h-0 min-w-0 items-end self-end"><CellDecision pick={pick!} part={part} node={child} formId={formId} /></div>}
          <div className="col-span-2 col-start-1 min-w-0"><Display node={child} value={fieldOf(item, child.name)} path={[...path, child.name]} pick={pick} formId={formId} /></div>
        </dd>
      </div>
    })}
  </dl>
}

function Display({ node, value, path = [], pick, formId }: {
  node: SchemaNode | null; value: unknown; path?: Path; pick?: PartPick
  /** A card's cell: picked again, it is its own editor's field, and its decision (on the label's line) saves it. */
  formId?: string
}) {
  // A long table with a cell picked shows that cell's row, and stays on it when the cell is unpicked: only "Show all
  // rows" opens the rest.
  const place = pick ? partKey(pick.valueId, path) : null
  const [allRows, setAllRows] = useState(() => place !== null && unfolded.has(place))
  const [shownRow, setShownRow] = useState<number | null>(null)
  if (value === null || value === undefined || !node || typeof value !== 'object') {
    if (!pick) return <span className="break-words">{shownValue(value)}</span>
    const key = partKey(pick.valueId, path), part = pick.parts.get(key), selected = pick.selected === key, linked = Boolean(part?.link)
    const state = stateOf(pick, part)
    // The picked cell reads as a field: picking it again edits it (an approved one is undone first).
    const edit = pick.review?.open && part && editable(part) ? pick.review.edit : undefined
    const shown = shownValue(value)
    const glyph = <>{state === 'approved' && <ApprovedGlyph />}{state === 'edited' && <EditedGlyph />}{state === 'to-check' && <DoubtGlyph />}</>
    // The editor is the cell itself, made a field: the same box, glyph and wrapping.
    if (selected && edit?.active && formId) return <CellEditor pick={pick} part={part!} node={node} formId={formId} lead={glyph} fieldClass="rounded-sm px-1" />
    return <button type="button" aria-pressed={selected} data-result-part-key={key} data-review-part={JSON.stringify(path)}
      aria-label={part ? `${part.name}: ${shown}${state && state !== 'unread' ? `, ${PART_STATE_WORD[state].toLowerCase()}` : ''}` : undefined}
      title={linked ? selected && edit ? 'Click to edit' : undefined : 'Source not found'}
      onClick={() => selected && edit ? edit.start() : pick.onPick(selected ? null : key)}
      className={`flex w-full ${selected && edit ? 'cursor-text' : 'cursor-pointer'} items-start gap-1 rounded-sm px-1 text-left break-words outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        state ? stateClass[state] : ''} ${selected ? 'bg-ev-soft ring-2 ring-accent' : linked ? 'hover:bg-ev-ghost' : state && state !== 'unread' ? '' : 'text-ink-muted hover:bg-surface-muted'}`}>
      {glyph}
      <span className="min-w-0">{shown}</span>
    </button>
  }
  if (node.type === 'object' && !Array.isArray(value)) return <Fields columns={node.children} item={value} path={path} pick={pick} />
  if (node.type === 'array' && Array.isArray(value)) {
    if (value.length === 0) return <span>No items</span>
    if (node.children) {
      const columns = node.children
      // The picked cell's row and column, so the cell is found again by its headers.
      const here = within(path, pick?.selected ? pick.parts.get(pick.selected)?.path : undefined)
      const at = here?.[path.length], row = typeof at === 'number' ? at : shownRow
      if (row !== shownRow) setShownRow(row)
      const only = !allRows && value.length > LONG_TABLE ? row : null
      const rest = only !== null && <Button variant="ghost" className="self-start" onClick={() => { if (place) unfolded.add(place); setAllRows(true) }}>Show all {value.length} rows</Button>
      // Long text or nested lists do not fit the narrow rail as columns: each row becomes a card of its fields.
      if (!fitsRail(columns, value)) return <ol aria-label={node.name} className="m-0 flex list-none flex-col gap-2 p-0">
        {value.map((item, index) => {
          if (only !== null && index !== only) return null
          const open = approvable(pick, [...path, index])
          return <li key={index} aria-label={`${node.name} #${index + 1}`} className="rounded-md border border-line">
            <div className={`flex min-h-6 items-center gap-2 rounded-t-md px-2 text-compact font-semibold tabular-nums text-ink-muted ${on(here?.[path.length] === index)}`}>
              #{index + 1}
              {open.length > 0 && <Button variant="ghost" className="ml-auto py-0.5" aria-label={`Approve row ${index + 1}`}
                onClick={() => pick!.review!.onApproval(open, true)}><ApprovedGlyph className="text-current" />Approve row</Button>}
            </div>
            <div className="p-2"><Fields columns={columns} item={item} path={[...path, index]} pick={pick} /></div>
          </li>
        })}
        {rest && <li>{rest}</li>}
      </ol>
      const picked = pick?.review && here?.length === path.length + 2 ? pick.parts.get(pick.selected!) : undefined
      const decided = picked && stateOf(pick!, picked) ? picked : undefined
      return <div className="flex flex-col gap-1">
        <div className="max-w-full overflow-x-auto">
          <table aria-label={node.name} className="w-full border-collapse text-left text-secondary text-ink">
            <thead><tr>{pick && <td className="border border-line bg-surface-muted" />}{columns.map(child => <th key={child.id} scope="col"
              className={`${header} ${on(here?.[path.length + 1] === child.name)}`}>{child.name}</th>)}</tr></thead>
            <tbody>{value.map((item, index) => (only === null || index === only) && <tr key={index}>
              {pick && <th scope="row" className={`${header} text-right text-ink-muted tabular-nums ${on(here?.[path.length] === index)}`}>{index + 1}</th>}
              {columns.map(child => <td key={child.id} className={`border border-line align-top ${pick ? 'p-0.5' : 'px-2 py-1'}`}>
                <Display node={child} value={fieldOf(item, child.name)} path={[...path, index, child.name]} pick={pick} />
              </td>)}
            </tr>)}</tbody>
          </table>
        </div>
        {/* A table whose cells are reviewed keeps a bar under it for the picked cell's decision and editor: there from
            the start, as tall empty as full, so picking a cell moves nothing. */}
        {pick?.review && [...pick.parts.values()].some(part => part.reviewable && within(path, part.path)) && (
          <div className="flex min-h-9 items-center rounded-md border border-line bg-surface px-1.5 py-0.5">
            {decided ? <CellDecision pick={pick} part={decided} node={columns.find(child => child.name === here?.[path.length + 1]) ?? null} />
              : <span className={`${said} text-ink-muted`}>{pick.review.open ? 'Pick a cell to approve or edit it.' : 'Pick a cell to see its decision.'}</span>}
          </div>
        )}
        {rest}
      </div>
    }
    return <ol className="m-0 list-decimal space-y-1 pl-5">
      {value.map((item, index) => <li key={index} className="break-words">
        {pick ? <Display node={null} value={item} path={[...path, index]} pick={pick} /> : shownValue(item)}
      </li>)}
    </ol>
  }
  return <span className="break-words">{shownValue(value)}</span>
}

/** How the parts stand, and every cell still open approved in one decision. */
function PartsSummary({ pick }: { pick: PartPick }) {
  const parts = [...pick.parts.values()]
  const counts = (['to-check', 'approved', 'edited'] as const)
    .map(state => ({ state, count: parts.filter(part => stateOf(pick, part) === state).length })).filter(each => each.count > 0)
  const open = approvable(pick, [])
  if (counts.length === 0 && open.length === 0) return null
  const all = open.length === parts.filter(part => part.reviewable).length
  // Two lines from the start, the counts and then the approval of what is left: the counts grow as cells are decided,
  // and on one shared line they would push that button down under the reviewer's hand.
  return <div className="flex flex-col gap-1">
    <div className="flex min-h-[1lh] flex-wrap items-center gap-x-3 text-compact text-ink-muted">
      {counts.map(({ state, count }) => <span key={state} className="inline-flex items-center gap-1">
        <span aria-hidden="true" className={`size-2.5 rounded-sm ${stateClass[state]}`} />{count} {PART_STATE_WORD[state].toLowerCase()}
      </span>)}
    </div>
    {open.length > 0 && <Button variant="outline-positive" className="self-end" onClick={() => pick.review!.onApproval(open, true)}>
      <ApprovedGlyph className="text-current" />Approve {all ? 'all' : 'remaining'} {open.length} {open.length === 1 ? 'cell' : 'cells'}
    </Button>}
  </div>
}

/** Display the saved value using its producing schema; absent cells stay visible. With `pick`, `path` is the value's
 *  result path and every scalar in it picks its part; picking the chosen one again opens its editor when it has one,
 *  else chooses the whole value. */
export default function ReviewedValueDisplay(props: {
  node: SchemaNode | null; value: unknown; path?: Path; pick?: PartPick
}) {
  if (!props.pick?.review) return <Display {...props} />
  return <div className="flex flex-col gap-2"><PartsSummary pick={props.pick} /><Display {...props} /></div>
}
