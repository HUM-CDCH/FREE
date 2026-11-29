import type { SourceIngestionListing } from '../../shared/sourceDocumentIngestion.contract'
import { ProjectContextRequestError } from './transport'

export const INGESTION_ACTIVE_POLL_MS = 3000
export const INGESTION_IDLE_POLL_MS = 30000
export const INGESTION_BACKOFF_MS = [3000, 6000, 12000, 30000] as const

export type IngestionReading =
  | { kind: 'listed'; listing: SourceIngestionListing }
  | { kind: 'unavailable' }
  /** 404: the Project Context no longer exists for this account. */
  | { kind: 'gone' }

export type IngestionPoller = { readNow(): void; stop(): void }

export type IngestionPollingOptions = {
  /** Reads the listing; the poller does not know which IDs to name, the provider does. */
  list: (signal: AbortSignal) => Promise<SourceIngestionListing>
  onReading: (reading: IngestionReading) => void
  /** Whether the next read should come soon: live rows listed, or admitted uploads not yet resolved. */
  busy: () => boolean
  isHidden?: () => boolean
  onVisible?: (listener: () => void) => () => void
}

function documentVisibility(listener: () => void): () => void {
  const changed = () => {
    if (!document.hidden) listener()
  }
  document.addEventListener('visibilitychange', changed)
  return () => document.removeEventListener('visibilitychange', changed)
}

/**
 * Reads one Project Context's Source Ingestions: at once, then every 3 s while busy and every 30 s otherwise (so an
 * open tab still discovers work admitted elsewhere), starting reads only while visible and one at a time.
 * A failed read backs off and is reported as `unavailable`, never as an empty listing; a 404 stops the poller.
 */
export function startIngestionPolling(options: IngestionPollingOptions): IngestionPoller {
  const isHidden = options.isHidden ?? (() => document.hidden)
  const onVisible = options.onVisible ?? documentVisibility
  type Read = { controller: AbortController; next: 'poll' | 'immediate' }
  type Phase =
    | { phase: 'waiting-for-visibility' | 'stopped' }
    | { phase: 'scheduled'; timer: ReturnType<typeof setTimeout> }
    | { phase: 'reading'; read: Read }

  let phase: Phase = { phase: 'waiting-for-visibility' }
  let failures = 0
  function schedule(ms: number) {
    phase = { phase: 'scheduled', timer: setTimeout(read, ms) }
  }

  function read() {
    if (phase.phase === 'reading' || phase.phase === 'stopped') return
    if (phase.phase === 'scheduled') clearTimeout(phase.timer)
    if (isHidden()) {
      phase = { phase: 'waiting-for-visibility' }
      return
    }
    const operation: Read = { controller: new AbortController(), next: 'poll' }
    phase = { phase: 'reading', read: operation }
    void options.list(operation.controller.signal).then(
      (listing) => {
        if (!isCurrent(operation)) return
        failures = 0
        options.onReading({ kind: 'listed', listing })
        if (isCurrent(operation)) schedule(operation.next === 'immediate' ? 0
          : options.busy() ? INGESTION_ACTIVE_POLL_MS : INGESTION_IDLE_POLL_MS)
      },
      (error: unknown) => {
        if (!isCurrent(operation)) return
        if (error instanceof ProjectContextRequestError && error.status === 404) {
          stop()
          options.onReading({ kind: 'gone' })
          return
        }
        options.onReading({ kind: 'unavailable' })
        if (isCurrent(operation)) schedule(operation.next === 'immediate' ? 0
          : INGESTION_BACKOFF_MS[Math.min(failures++, INGESTION_BACKOFF_MS.length - 1)]!)
      },
    )
  }

  function isCurrent(operation: Read) {
    return phase.phase === 'reading' && phase.read === operation
  }

  function stop() {
    const previous = phase
    if (previous.phase === 'stopped') return
    phase = { phase: 'stopped' }
    if (previous.phase === 'scheduled') clearTimeout(previous.timer)
    if (previous.phase === 'reading') previous.read.controller.abort()
    stopVisible()
  }

  const stopVisible = onVisible(read)
  if (phase.phase === 'waiting-for-visibility') schedule(0)
  return {
    readNow() {
      if (phase.phase === 'reading') phase.read.next = 'immediate'
      else read()
    },
    stop,
  }
}
