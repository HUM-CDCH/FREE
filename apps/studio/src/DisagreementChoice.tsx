import { useState } from 'react'
import { shownValue, type RailRow } from './reviewVocabulary'
import { Button } from './ui'

/** A choice is explicit at every disagreeing place; nothing starts selected. A decided value changes through Undo. */
export default function DisagreementChoice({ parts, onChoose, confirm }: {
  parts: NonNullable<RailRow['disagreement']>
  onChoose?: (choices: { path: string[]; value: unknown }[]) => void
  confirm?: string
}) {
  const [picks, setPicks] = useState<Record<number, number>>({})
  const complete = (selection: typeof picks) => parts.every((_, index) => selection[index] !== undefined)
  const save = (selection: typeof picks) => onChoose?.(parts.map((entry, index) => ({
    path: entry.path, value: entry.alternatives[selection[index]!]!.value,
  })))
  function choose(part: number, alternative: number) {
    const next = { ...picks, [part]: alternative }
    setPicks(next)
    if (!confirm && complete(next)) save(next)
  }
  return <div className="space-y-2">
    {parts.map((part,index)=><fieldset key={part.part} className="m-0 min-w-0 space-y-2 border-0 p-0">
      {part.part && <legend className="font-mono text-secondary text-ink">{part.part}</legend>}
      {part.alternatives.map((alternative,position)=><div key={position} className="flex items-start justify-between gap-2 rounded-md border border-line p-2">
        <div className="min-w-0"><p className="m-0 break-words text-content text-ink">{shownValue(alternative.value)}</p>
          <p className="m-0 text-compact text-ink-muted">read in {alternative.pages??'source'}{onChoose && ' · not checked'}</p></div>
        {onChoose && <Button aria-label={`Use ${shownValue(alternative.value)}`} aria-pressed={picks[index]===position}
          onClick={()=>choose(index,position)}>Use this</Button>}
      </div>)}
    </fieldset>)}
    {confirm && onChoose && <Button variant="positive" disabled={!complete(picks)} onClick={()=>save(picks)}>{confirm}</Button>}
  </div>
}
