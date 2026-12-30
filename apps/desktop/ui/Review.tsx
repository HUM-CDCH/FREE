import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import type { ParsedDocument } from 'extraction/parsed-document'
import type { ExtractionAttempt } from '../../studio/shared/extraction.contract'
import { createCellDrafts, type CellDrafts } from '../../studio/src/cellDrafts'
import { useDurableApi, type DurableResultsFlushHandle } from '../../studio/src/durableApi'
import { createDurableReader, useKeyedController, type DurableReader } from '../../studio/src/durableReader'
import { DurableResults } from '../../studio/src/DurableResults'
import type { CurrentResultSchema } from '../../studio/src/resultSchema'
import { jobStatus, sourceFailureHelp, type DesktopJobSummary } from './session.ts'

export type ReviewFlushHandle = DurableResultsFlushHandle

export type DisplayedSnapshot = {
  jobId: string
  version: number
  failed: boolean
  pinnedCut?: boolean
}

export type { DisplayedCutInfo } from '../../studio/src/useRailReview'

type ResultsProps = ComponentProps<typeof DurableResults>
export type ProposedCorrections = NonNullable<ResultsProps['proposed']>

export function jobToExtractionAttempt(job: DesktopJobSummary): ExtractionAttempt {
  const status = jobStatus(job)
  return {
    extractionId: job.id,
    sourceDocumentId: job.documentId ?? job.inputs.sourceRevisionId,
    sourceRepresentationRevisionId: job.inputs.sourceRevisionId,
    schemaRevisionId: job.inputs.schemaRevisionId,
    strategy: job.inputs.strategy,
    requestedModels: null,
    requestedSettings: job.inputs.strategy === 'ARTICLE'
      ? { article: { context: 'full' } }
      : { unified: {} },
    executionStatus: status === 'INTERRUPTED' ? 'PAUSED' : status,
    finalizedReview: null,
    batchExtractionId: job.inputs.batchId ?? null,
    createdAt: '',
  } as ExtractionAttempt
}

type Props = Pick<ResultsProps,
  | 'initialCut' | 'documentRevisionId' | 'onSchema' | 'controlled' | 'readOnly' | 'locked'
  | 'headerSlot' | 'historySlot' | 'historyShown' | 'menuItems' | 'selection' | 'proposed'
  | 'nextReview' | 'extractionSchemaId' | 'onPinnedDocument' | 'onReviewProgress'
  | 'onShowResults' | 'onShowHistory' | 'onOpenLatest' | 'onValueHistory' | 'onCompare'
  | 'onOpenSavedCorrection' | 'onDisplayedCut' | 'onRegisterFlush'
> & {
  job: DesktopJobSummary
  currentIncompletePages?: readonly number[]
  projectId?: string
  /** Shared keyed reader lifted by Inspector; created internally when omitted (e.g. standalone tests). */
  reader?: DurableReader | null
  /** Shared cell drafts map; created internally when omitted. */
  drafts?: CellDrafts
  /** Explicit mount nonce bumped only when the host navigates to a new cut/live target (not when Results clears its own cut). */
  cutNonce?: number
  parsedDocument?: ParsedDocument | null
  currentSchema?: CurrentResultSchema | null
  visible?: boolean
  refreshKey?: number
  controls?: ReactNode
  onEvidence?: ResultsProps['onEvidence']
  onFinalize?: ResultsProps['onReviewFinalized']
}

const noopEvidence = () => {}

/**
 * Thin Desktop host around Studio's real `DurableResults` orchestrator.
 * Preserves Desktop's quit/navigation flush handle (`onRegisterFlush`), admission lock (`locked`),
 * live/historical displayed-cut tracking (`onDisplayedCut`), and in-app correction navigation.
 */
export default function Review({
  job,
  projectId,
  reader,
  drafts,
  initialCut = null,
  cutNonce,
  parsedDocument = null,
  documentRevisionId,
  currentIncompletePages,
  currentSchema = null,
  visible = true,
  refreshKey = 0,
  controls = null,
  onEvidence = noopEvidence,
  onFinalize,
  ...results
}: Props) {
  const api = useDurableApi()
  const attempt = useMemo(() => jobToExtractionAttempt(job), [job])
  const ownReader = useKeyedController(
    reader === undefined ? job.id : null,
    () => createDurableReader(attempt, api),
  )
  const effectiveReader = reader === undefined ? ownReader : reader
  const [ownDrafts] = useState(createCellDrafts)
  const effectiveDrafts = drafts ?? ownDrafts

  // Nudge the shared durable reader whenever Desktop workspace state reports a newer snapshot/lifecycle
  // state or chat-proposed corrections complete saving.
  const prevRefreshKeyRef = useRef(refreshKey)
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return
    prevRefreshKeyRef.current = refreshKey
    void effectiveReader?.refresh({ forcePage: true })
  }, [refreshKey, effectiveReader])

  const prevJobSigRef = useRef(`${job.id}:${job.version}:${job.state}:${job.intent}:${job.reviewed ? 1 : 0}`)
  useEffect(() => {
    const sig = `${job.id}:${job.version}:${job.state}:${job.intent}:${job.reviewed ? 1 : 0}`
    if (prevJobSigRef.current === sig) return
    prevJobSigRef.current = sig
    void effectiveReader?.refresh()
  }, [job.id, job.version, job.state, job.intent, job.reviewed, effectiveReader])

  const cutKey = cutNonce !== undefined
    ? `${job.id}:${cutNonce}`
    : `${job.id}:${initialCut ? `${initialCut.snapshotVersion}:${initialCut.feedbackVersion}` : 'live'}`

  return (
    <div data-results-panel className="flex h-full min-h-0 flex-col">
      {controls}
      <div className="min-h-0 flex-1">
        <DurableResults
          {...results}
          key={cutKey}
          attempt={attempt}
          failureHelp={sourceFailureHelp(job, documentRevisionId, currentIncompletePages)}
          reader={effectiveReader}
          initialCut={initialCut}
          drafts={effectiveDrafts}
          document={parsedDocument}
          documentRevisionId={documentRevisionId ?? job.inputs.sourceRevisionId}
          currentSchema={currentSchema}
          sourceDocumentName={job.inputs.sourceName}
          onEvidence={onEvidence}
          onReviewFinalized={onFinalize}
          railOpen={visible}
          projectContextId={projectId}
        />
      </div>
    </div>
  )
}
