import { useEffect, useRef, useState } from 'react'
import type { SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import { Button } from './ui'

type Page = readonly SchemaRevisionSummary[]
type Request = { first: Page; controller: AbortController }

/** Older revisions are immutable. Never attach a late page to another version history. */
export function useTemplateHistory(
  first: Page | undefined,
  load: (before: number, signal: AbortSignal) => Promise<Page>,
) {
  const request = useRef<Request | null>(null)
  const [extra, setExtra] = useState<{ first: Page; rows: Page; loading?: boolean; error?: boolean }>()
  const current = first && extra?.first === first ? extra : undefined
  const revisions = [...(first ?? []), ...(current?.rows ?? [])].sort((a, b) => b.revisionNumber - a.revisionNumber)
  const before = revisions.at(-1)?.revisionNumber ?? 0

  useEffect(() => () => {
    if (request.current?.first === first) request.current?.controller.abort()
  }, [first])

  async function older() {
    if (!first || before <= 1 || current?.loading) return
    const controller = new AbortController()
    request.current?.controller.abort()
    request.current = { first, controller }
    const rows = current?.rows ?? []
    setExtra({ first, rows, loading: true })
    try {
      const page = await load(before, controller.signal)
      if (controller.signal.aborted) return
      if (!page.length || page.some(row => row.revisionNumber >= before || row.extractionSchemaId !== first[0]?.extractionSchemaId))
        throw new Error('Invalid template history page')
      setExtra({ first, rows: [...rows, ...page] })
    } catch {
      if (!controller.signal.aborted) setExtra({ first, rows, error: true })
    }
  }

  return {
    revisions,
    more: before > 1 && (
      <div className="flex flex-wrap items-center justify-center gap-2 py-2">
        {current?.error && <span role="alert" className="text-compact text-danger">Could not load older versions. Try again.</span>}
        <Button size="sm" variant="secondary" disabled={current?.loading} onClick={() => void older()}>
          {current?.loading ? 'Loading versions…' : 'Show older versions'}
        </Button>
      </div>
    ),
  }
}
