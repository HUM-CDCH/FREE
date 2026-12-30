import { useRef, useState } from 'react'
import Button from './ui/Button'

export function HistoryPages({ page, next, turn }: {
  page: number
  next?: string
  turn: (cursor?: string) => void
}) {
  const label = useRef<HTMLSpanElement>(null)
  // Keep the focus target mounted while page one reloads after a return trip.
  const [navigated, setNavigated] = useState(false)
  if (page === 1 && !next && !navigated) return null
  const go = (cursor?: string) => {
    setNavigated(true)
    label.current?.focus()
    turn(cursor)
  }
  return (
    <nav aria-label="Extraction history pages" className="flex flex-wrap items-center gap-2 pt-2">
      {page > 1 && <Button onClick={() => go()}>Newer extractions</Button>}
      <span ref={label} tabIndex={-1} role="status" className="text-compact text-ink-muted">Page {page}</span>
      {next && <Button onClick={() => go(next)}>Older extractions</Button>}
    </nav>
  )
}
