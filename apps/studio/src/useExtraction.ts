import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ExtractionMethodIntent } from 'extraction/extraction-method'
import { ApiRequestError, readExtraction, requestExtraction } from './api'
import type { ExtractionAttempt, ExtractionStrategy } from '../shared/extraction.contract'
import { isRecord } from '../shared/template'

/** Shown when a status read fails; the last known state stays on screen. */
export const MONITOR_DISCONNECTED =
  'Unable to update status. The extraction may still be running.'
/** Shown when the server denies or cannot find the monitored Extraction. */
export const EXTRACTION_UNAVAILABLE =
  'Extraction status is unavailable: it was not found or access was denied.'
export const ADMISSION_UNCERTAIN =
  'Extraction admission is uncertain. Reconnect to check the original run before starting another.'

type ExtractionRunRequest = Readonly<{
  sourceRepresentationRevisionId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  /** One-based page the researcher was reading when Run was clicked. */
  startPage?: number
  /** The saved method read at the click; admission refuses it if the account's changed since. */
  method: ExtractionMethodIntent
}>

export type ReviewTarget = {
  sourceRepresentationId: string
  /** Current Schema Revision safe to extract with, or null while the editor draft differs from the acknowledged
   *  revision. */
  schemaRevisionId: string | null
}

type UseExtractionOptions = {
  schemaReady: boolean
  indexing: boolean
  /** The controller's Extraction reached COMPLETED, FAILED or STOPPED while it was observed here. */
  onTerminal: (attempt: ExtractionAttempt, isRerun: boolean) => void
  onError: (message: string) => void
  /** The server refused a run because the Source Representation it names was superseded by reprocessing. Nothing
   *  failed, so `onError` is not called. */
  onSuperseded?: () => void
  /** Admission refused the run (`code`: a changed saved method, a pending migration or a record-scope refusal):
   *  nothing started. The caller re-reads the saved method on `METHOD_CHANGED`. */
  onMethodChanged?: (message: string, code: string) => void
  /** Admission refused the run while the document's latest Extraction, `extractionId`, is unfinished (ADR 0020): nothing
   *  started, so `onError` is not called. */
  onInProgress?: (message: string, extractionId: string) => void
  /** The POST may have committed; its identity stays reserved until the monitor reconciles it. */
  onAdmissionUncertain?: (extractionId: string) => void
  /** A new admission was acknowledged, immediately or by reconnecting the original request. */
  onAdmitted?: (attempt: ExtractionAttempt) => void
  initialAttempt?: ExtractionAttempt | null
  reviewTarget?: ReviewTarget | null
  /** Identifies which Source Document `initialAttempt` belongs to: `attempt` is reseeded whenever it changes. */
  documentKey?: string
}

/** An unanswered admission owns the original request and identity until a read or replay settles it. */
type AdmissionRequest = {
  extractionId: string
  isRerun: boolean
  request: ExtractionRunRequest
}

type Admission =
  | { phase: 'idle' }
  | { phase: 'posting' | 'reconciling'; pending: AdmissionRequest; controller: AbortController }
  | { phase: 'disconnected'; pending: AdmissionRequest; error: string }

const IDLE_ADMISSION: Admission = { phase: 'idle' }

const TERMINAL: ReadonlySet<ExtractionAttempt['executionStatus']> = new Set(['COMPLETED', 'FAILED', 'STOPPED'])

/** Admitted work whose lifecycle can still change without a researcher's command. */
export function isActive(attempt: ExtractionAttempt | null): boolean {
  return Boolean(attempt && ['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'].includes(attempt.executionStatus))
}

function definiteRejection(error: unknown): error is ApiRequestError {
  return error instanceof ApiRequestError && error.status >= 400 && error.status < 500
}

/** PR #140: a run on a Source Representation that reprocessing replaced is refused before anything starts. */
const SOURCE_REPRESENTATION_SUPERSEDED = 'source_representation_superseded'
/** ADR 0020: canRun's rule, enforced by admission against what this page may not have seen; it names the Extraction. */
const EXTRACTION_IN_PROGRESS = 'extraction_in_progress'
export const METHOD_CHANGED = 'method_changed'
/** A strategy the schema's saved Article/Catalog scope does not name (or none saved): said like a changed method. */
const ADMISSION_REFUSALS: ReadonlySet<string> = new Set([
  METHOD_CHANGED, 'record_scope_required', 'record_scope_mismatch',
])

/** The server's own words for a refusal: `ApiRequestError` prefixes its message with `<code>: `. */
function serverMessage(error: ApiRequestError): string {
  const prefix = `${error.code}: `
  return error.code && error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message
}

export type ExtractionController = ReturnType<typeof useExtraction>

export function useExtraction({
  schemaReady,
  indexing,
  onTerminal,
  onError,
  onSuperseded,
  onMethodChanged,
  onInProgress,
  onAdmissionUncertain,
  onAdmitted,
  initialAttempt = null,
  reviewTarget = null,
  documentKey = '',
}: UseExtractionOptions) {
  const [attempt, setAttempt] = useState<ExtractionAttempt | null>(initialAttempt)
  const currentAttemptRef = useRef(attempt)
  useLayoutEffect(() => { currentAttemptRef.current = attempt })
  const [admission, setAdmission] = useState<Admission>(IDLE_ADMISSION)
  // The ref guards commands and responses that can arrive before React paints the transition.
  const admissionRef = useRef(admission)
  function transition(next: Admission) {
    admissionRef.current = next
    setAdmission(next)
  }
  /** The run this page started, so either observer's terminal report says whether it was a re-run. Only the page that
   *  started a run knows, so a restored run, or one started elsewhere, is not called one. */
  const startedRef = useRef<{ extractionId: string; isRerun: boolean } | null>(null)
  const onTerminalRef = useRef(onTerminal)
  useEffect(() => { onTerminalRef.current = onTerminal })
  const onAdmittedRef=useRef(onAdmitted)
  useEffect(()=>{onAdmittedRef.current=onAdmitted})

  /** Admission and the durable reader share this transition check, so one terminal transition is announced once. */
  const acceptAttempt = useCallback((next: ExtractionAttempt, isRerun: boolean) => {
    const previous = currentAttemptRef.current
    currentAttemptRef.current = next
    setAttempt(next)
    if (TERMINAL.has(next.executionStatus) &&
      (previous?.extractionId !== next.extractionId || !TERMINAL.has(previous.executionStatus)))
      onTerminalRef.current(next, isRerun)
  }, [])

  function cancelAdmission() {
    const previous = admissionRef.current
    admissionRef.current = IDLE_ADMISSION
    if (previous.phase === 'posting' || previous.phase === 'reconciling') previous.controller.abort()
  }

  // Reset during render so a different document or reopened Extraction never shows the previous one's state.
  // A prop catching up to the attempt already on screen leaves its current admission alone.
  const [rendered, setRendered] = useState({ documentKey, initialExtractionId: initialAttempt?.extractionId, scope: 0 })
  const documentChanged = rendered.documentKey !== documentKey
  const initialChanged = rendered.initialExtractionId !== initialAttempt?.extractionId
  if (documentChanged || initialChanged) {
    const reset = documentChanged || initialAttempt?.extractionId !== attempt?.extractionId
    setRendered({ documentKey, initialExtractionId: initialAttempt?.extractionId, scope: rendered.scope + Number(reset) })
    if (reset) {
      setAttempt(initialAttempt)
      setAdmission(IDLE_ADMISSION)
    }
  }

  // A new scope cancels even when posting and resetting were batched into the same render.
  useLayoutEffect(() => cancelAdmission, [rendered.scope])

  function acknowledge(next: ExtractionAttempt, pending: AdmissionRequest) {
    transition(IDLE_ADMISSION)
    acceptAttempt(next, pending.isRerun)
    onAdmittedRef.current?.(next)
  }

  async function reconcile(pending: AdmissionRequest) {
    const operation = { phase: 'reconciling' as const, pending, controller: new AbortController() }
    transition(operation)
    let extraction: ExtractionAttempt
    try {
      ({ extraction } = await readExtraction(pending.extractionId, operation.controller.signal))
    } catch (error) {
      if (admissionRef.current !== operation) return
      transition({
        phase: 'disconnected', pending,
        error: error instanceof ApiRequestError && (error.status === 403 || error.status === 404)
          ? EXTRACTION_UNAVAILABLE
          : MONITOR_DISCONNECTED,
      })
      return
    }
    if (admissionRef.current === operation) acknowledge(extraction, pending)
  }

  function reconnect() {
    const current = admissionRef.current
    if (current.phase === 'disconnected') void reconcile(current.pending)
  }

  /** The latest Extraction's durable reader reports each status it accepts here, the one sink for its controls. */
  const acceptDurableStatus = useCallback((extractionId: string, executionStatus: ExtractionAttempt['executionStatus']) => {
    const previous = currentAttemptRef.current
    if (!previous || previous.extractionId !== extractionId || previous.executionStatus === executionStatus) return
    acceptAttempt({ ...previous, executionStatus }, startedRef.current?.extractionId === extractionId && startedRef.current.isRerun)
  }, [acceptAttempt])

  function canAdmit(latest: ExtractionAttempt | null) {
    return schemaReady && !indexing &&
      (!latest || latest.executionStatus === 'COMPLETED' || latest.executionStatus === 'STOPPED')
  }

  // App may flush a pending schema draft before supplying its acknowledged revision to runExtraction.
  const canRun = reviewTarget !== null && admission.phase === 'idle' && canAdmit(attempt)

  /** A network failure leaves the same identity reserved. Read it before offering a replay. */
  async function postAdmission(pending: AdmissionRequest, originalRetry: boolean) {
    const operation = { phase: 'posting' as const, pending, controller: new AbortController() }
    transition(operation)
    startedRef.current = { extractionId: pending.extractionId, isRerun: pending.isRerun }
    let seed: ExtractionAttempt
    try {
      seed = await requestExtraction({ id: pending.extractionId, ...pending.request }, operation.controller.signal)
    } catch (error) {
      if (admissionRef.current !== operation) return null
      if (definiteRejection(error)) {
        transition(IDLE_ADMISSION)
        const unfinished = error.code === EXTRACTION_IN_PROGRESS && isRecord(error.details) ? error.details.extractionId : null
        if (error.code === SOURCE_REPRESENTATION_SUPERSEDED) onSuperseded?.()
        else if (typeof unfinished === 'string' && onInProgress) onInProgress(serverMessage(error), unfinished)
        else if (ADMISSION_REFUSALS.has(error.code ?? '') && !originalRetry) onMethodChanged?.(serverMessage(error), error.code!)
        else onError(serverMessage(error))
      } else {
        void reconcile(pending)
        onAdmissionUncertain?.(pending.extractionId)
      }
      return null
    }
    if (admissionRef.current !== operation) return null
    acknowledge(seed, pending)
    return seed
  }

  /** Replays only the unanswered descriptor, including its identity and the original inputs. */
  function retryAdmission() {
    const current = admissionRef.current
    if (current.phase !== 'disconnected' || !canAdmit(currentAttemptRef.current)) return Promise.resolve(null)
    return postAdmission(current.pending, true)
  }

  async function runExtraction(
    method: ExtractionMethodIntent,
    target: ReviewTarget | null = reviewTarget,
    strategy: ExtractionStrategy = 'ARTICLE',
    startPage: number | null = null,
  ) {
    const latest = currentAttemptRef.current
    if (!target?.schemaRevisionId || !canAdmit(latest)) return null
    const request = {
      sourceRepresentationRevisionId: target.sourceRepresentationId,
      schemaRevisionId: target.schemaRevisionId,
      strategy,
      ...(startPage === null ? {} : { startPage }),
      method,
    }
    const current = admissionRef.current
    if (current.phase === 'disconnected' && JSON.stringify(current.pending.request) === JSON.stringify(request))
      return postAdmission(current.pending, false)
    if (current.phase !== 'idle') return null
    return postAdmission({
      extractionId: crypto.randomUUID(), isRerun: latest !== null, request: structuredClone(request),
    }, false)
  }

  return {
    attempt,
    /** A run request is awaiting the server's acknowledgement. */
    admitting: admission.phase === 'posting',
    canRun,
    acceptDurableStatus,
    runExtraction,
    /** The uncertain admission's read failed; the last known attempt stays on screen. */
    monitorError: admission.phase === 'disconnected' ? admission.error : null,
    /** Reads the uncertain admission's identity again; never posts. */
    reconnect,
    /** An unanswered admission can be safely replayed with its original inputs when reads cannot find it. */
    retryAdmission: admission.phase === 'idle' ? null : retryAdmission,
  }
}
