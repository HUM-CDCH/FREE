import { useCallback, useEffect, useRef, useState } from 'react'
import { useDurableApi } from './durableApi'

/** Document and value History use the same window. Keep only the cursors when paging,
 * so the next page can cross runs without matching values or with identical timestamps. */
export function useHistoryPage<T>(
  projectContextId: string,
  visible: boolean,
  refreshKey: string,
  read: (signal: AbortSignal, before?: string) => Promise<T>,
) {
  const api = useDurableApi()
  const [history, setHistory] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [syncGeneration, setSyncGeneration] = useState(0)
  const [cursors, setCursors] = useState<string[]>([])
  const [scope, setScope] = useState({ visible, read })
  const active = useRef<AbortController | null>(null)
  const before = cursors.at(-1)

  if (read !== scope.read || visible !== scope.visible) {
    setScope({ visible, read })
    if (read !== scope.read) setCursors([])
    setHistory(null)
    setError(null)
  }

  const invalidate = useCallback(() => {
    // Abort synchronously before passive effect cleanup so a stale response cannot restore deleted rows.
    active.current?.abort()
    setHistory(null)
    setError(null)
  }, [])

  useEffect(() => {
    if (!visible || !projectContextId || !api.subscribeSchemaSync) return
    return api.subscribeSchemaSync(projectContextId, (event) => {
      if (event.kind === 'deleted' || event.kind === 'focus') {
        invalidate()
        setSyncGeneration(n => n + 1)
      }
    })
  }, [visible, projectContextId, api, invalidate])

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    active.current = controller
    read(controller.signal, before).then(
      result => {
        if (controller.signal.aborted) return
        setHistory(result)
        setError(null)
      },
      cause => {
        if (controller.signal.aborted) return
        setHistory(null)
        setError(cause instanceof Error ? cause.message : 'The history could not be read.')
      },
    )
    return () => {
      controller.abort()
      if (active.current === controller) active.current = null
    }
  }, [visible, read, before, refreshKey, syncGeneration])

  return {
    history, error, page: cursors.length + 1,
    turn: (cursor?: string) => {
      invalidate()
      setCursors(cursor ? [...cursors, cursor] : cursors.slice(0, -1))
    },
  }
}
