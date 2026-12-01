import { Fragment, useState } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { partKey, type ValuePart } from '../durableRailModel'
import { PART_STATE_WORD, partState, type PartState, type PartsReview } from '../partReview'
import { shownValue } from '../reviewVocabulary'
import Button from './Button'
import { ApprovedGlyph, DoubtGlyph, EditedGlyph, UndoGlyph } from './icons'
import ReviewedValueEditor from './ReviewedValueEditor'

/** Picking a part of the shown value: each scalar is a button naming its part (`partKey` of `valueId` and its path).
 *  With `review`, each part also shows its state and the picked one can be approved or edited on its own; picking it
 *  again edits it, or chooses the whole value when it cannot be edited. */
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
const approvable = (pick: PartPick | undefined, path: Path) => pick?.review?.open
  ? [...pick.parts.values()].filter(part => part.reviewable && !part.approved && within(path, part.path)) : []
// shortcut: counted characters stand in for the rail's measured width; measure the container if the rail becomes resizable.
const fitsRail = (columns: readonly SchemaNode[], rows: readonly unknown[]) => columns.reduce((width, column) => width + rows.reduce<number>(
  (widest, row) => { const cell = fieldOf(row, column.name); return Math.max(widest, cell !== null && typeof cell === 'object' ? Infinity : shownValue(cell).length) },
  column.name.length), 0) <= 40

/** The picked cell's own decision, shown where the cell is so it is never a scroll away: `inline`, beside the cell
 *  itself; under a table row, in a box of the table's width, which also holds the cell's editor. */
function CellDecision({ pick, part, node, inline = false }: { pick: PartPick; part: ValuePart; node: SchemaNode | null; inline?: boolean }) {
  const review = pick.review, state = stateOf(pick, part), edit = review?.edit
  if (!review || !state) return null
  const key = (letter: string) => <kbd aria-hidden="true" className="rounded border border-current/30 px-1 font-mono text-compact font-normal opacity-80">{letter}</kbd>
  return <div role="group" aria-label={`Decision for ${part.name}`} className={inline ? 'flex flex-wrap items-center gap-1.5'
    : 'mt-1 flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface p-1.5'}>
    {review.open && edit?.active ? <div className="w-full">
      <ReviewedValueEditor node={node} initial={part.value} saveLabel={review.advance ? 'Save and next' : 'Save'}
        onSave={value => edit.save(part, value)} onCancel={edit.cancel} />
    </div> : state === 'approved' || state === 'edited' ? <>
      <span className="text-secondary font-semibold text-ink">{PART_STATE_WORD[state]}</span>
      {state === 'edited' && <span className="text-compact text-ink-muted [overflow-wrap:anywhere]">Original: <s>{shownValue(part.extracted)}</s></span>}
      {review.open && <Button variant="ghost" onClick={() => review.onApproval([part], false)}><UndoGlyph />{state === 'edited' ? 'Undo edit' : 'Undo approval'}</Button>}
    </> : review.open ? <>
      {state === 'unrecorded' && <span className="text-compact text-ink-muted">{PART_STATE_WORD[state]}</span>}
      <Button variant="outline-positive" title="Approves only this cell" onClick={() => review.onApproval([part], true)}>
        <ApprovedGlyph className="text-current" />
        {review.advance ? <>Approve and next {key('A')}</> : 'Approve'}
      </Button>
      {edit && <Button onClick={edit.start}><EditedGlyph className="text-current" />Edit {review.advance && key('E')}</Button>}
      {!inline && <span className="text-compact text-ink-muted">Only this cell</span>}
    </> : <span className="text-secondary text-ink-muted">{PART_STATE_WORD[state]}</span>}
  </div>
}

function Fields({ columns, item, path, pick }: { columns: readonly SchemaNode[]; item: unknown; path: Path; pick?: PartPick }) {
  return <dl className="m-0 space-y-2 text-content text-ink">
    {columns.map(child => <div key={child.id}>
      <dt className="truncate font-mono text-compact text-ink-muted" title={child.name}>{child.name}</dt>
      <dd className="m-0"><Display node={child} value={fieldOf(item, child.name)} path={[...path, child.name]} pick={pick} /></dd>
    </div>)}
  </dl>
}

function Display({ node, value, path = [], pick, inTable = false }: {
  node: SchemaNode | null; value: unknown; path?: Path; pick?: PartPick; inTable?: boolean
}) {
  // A long table with a cell picked shows that cell's row, and stays on it when the cell is unpicked: only "Show all
  // rows" opens the rest.
  const [allRows, setAllRows] = useState(false)
  const [shownRow, setShownRow] = useState<number | null>(null)
  if (value === null || value === undefined || !node || typeof value !== 'object') {
    if (!pick) return <span className="break-words">{shownValue(value)}</span>
    const key = partKey(pick.valueId, path), part = pick.parts.get(key), selected = pick.selected === key, linked = Boolean(part?.link)
    const state = stateOf(pick, part)
    // The picked cell reads as a field: picking it again edits it there (an approved one is undone first).
    const edit = pick.review?.open && part?.reviewable && (!part.approved || part.edited) ? pick.review.edit : undefined
    const shown = shownValue(value)
    const cell = selected && edit?.active && !inTable ? <div className="min-w-0 basis-full">
      <ReviewedValueEditor node={node} initial={value} saveLabel={pick.review!.advance ? 'Save and next' : 'Save'}
        onSave={edited => edit.save(part!, edited)} onCancel={edit.cancel} />
    </div> : <button type="button" aria-pressed={selected} data-result-part-key={key}
      aria-label={part ? `${part.name}: ${shown}${state && state !== 'unread' ? `, ${PART_STATE_WORD[state].toLowerCase()}` : ''}` : undefined}
      title={linked ? undefined : 'Source not found'}
      onClick={() => selected && edit ? edit.start() : pick.onPick(selected ? null : key)}
      className={`flex ${inTable ? 'w-full' : `min-w-0 flex-1 ${shown.length > 24 ? 'basis-full' : 'basis-40'}`} ${selected && edit ? 'cursor-text' : 'cursor-pointer'} items-start gap-1 rounded-sm px-1 text-left break-words outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        state ? stateClass[state] : ''} ${selected ? 'bg-ev-soft ring-2 ring-accent' : linked ? 'hover:bg-ev-ghost' : state && state !== 'unread' ? '' : 'text-ink-muted hover:bg-surface-muted'}`}>
      {state === 'approved' && <ApprovedGlyph />}{state === 'edited' && <EditedGlyph />}{state === 'to-check' && <DoubtGlyph />}
      <span className="min-w-0">{shown}</span>
    </button>
    // A table cell's decision goes under its row, where it has the table's width; elsewhere it sits beside the cell.
    if (inTable) return cell
    return <div className="flex flex-wrap items-start gap-1.5">
      {cell}
      {selected && part && !edit?.active && <CellDecision pick={pick} part={part} node={node} inline />}
    </div>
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
      const rest = only !== null && <Button variant="ghost" className="self-start" onClick={() => setAllRows(true)}>Show all {value.length} rows</Button>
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
      return <div className="max-w-full overflow-x-auto">
        <table aria-label={node.name} className="w-full border-collapse text-left text-secondary text-ink">
          <thead><tr>{pick && <td className="border border-line bg-surface-muted" />}{columns.map(child => <th key={child.id} scope="col"
            className={`${header} ${on(here?.[path.length + 1] === child.name)}`}>{child.name}</th>)}</tr></thead>
          <tbody>{value.map((item, index) => (only === null || index === only) && <Fragment key={index}>
            <tr>
              {pick && <th scope="row" className={`${header} text-right text-ink-muted tabular-nums ${on(here?.[path.length] === index)}`}>{index + 1}</th>}
              {columns.map(child => <td key={child.id} className={`border border-line align-top ${pick ? 'p-0.5' : 'px-2 py-1'}`}>
                <Display node={child} value={fieldOf(item, child.name)} path={[...path, index, child.name]} pick={pick} inTable />
              </td>)}
            </tr>
            {picked && here?.[path.length] === index && <tr><td colSpan={columns.length + 1} className="border border-line p-0.5">
              <CellDecision pick={pick!} part={picked} node={columns.find(child => child.name === here?.[path.length + 1]) ?? null} /></td></tr>}
          </Fragment>)}</tbody>
        </table>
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
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
    {counts.map(({ state, count }) => <span key={state} className="inline-flex items-center gap-1 text-compact text-ink-muted">
      <span aria-hidden="true" className={`size-2.5 rounded-sm ${stateClass[state]}`} />{count} {PART_STATE_WORD[state].toLowerCase()}
    </span>)}
    {open.length > 0 && <Button variant="outline-positive" className="ml-auto" onClick={() => pick.review!.onApproval(open, true)}>
      <ApprovedGlyph className="text-current" />Approve {all ? 'all' : 'remaining'} {open.length} {open.length === 1 ? 'cell' : 'cells'}
    </Button>}
  </div>
}

/** Display the saved value using its producing schema; absent cells stay visible. With `pick`, `path` is the value's
 *  result path and every scalar in it picks its part; picking the chosen one again chooses the whole value. */
export default function ReviewedValueDisplay(props: {
  node: SchemaNode | null; value: unknown; path?: Path; pick?: PartPick
}) {
  if (!props.pick?.review) return <Display {...props} />
  return <div className="flex flex-col gap-2"><PartsSummary pick={props.pick} /><Display {...props} /></div>
}
