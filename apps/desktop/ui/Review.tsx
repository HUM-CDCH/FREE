import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { EvidenceLink } from 'extraction/durable-types'
import type { ParsedDocument } from 'extraction/parsed-document'
import type { ExtractionAttempt } from '../../studio/shared/extraction.contract'
import { createCellDrafts, type CellDrafts } from '../../studio/src/cellDrafts'
import { useDurableApi, type DurableResultsFlushHandle } from '../../studio/src/durableApi'
import type { DurableReviewProgress, PinnedExtractionSource } from '../../studio/src/durableExtractionApi'
import { createDurableReader, useKeyedController, type DurableReader } from '../../studio/src/durableReader'
import { DurableResults } from '../../studio/src/DurableResults'
import type { SavedCorrectionLink, SavedReviewCut } from '../../studio/src/durableReviewLinks'
import type { CompareOpenRequest } from '../../studio/src/ExtractionCompareView'
import type { ProposedChange } from '../../studio/src/ProposedValueChange'
import type { MenuItem } from '../../studio/src/ResultsMenu'
import type { CurrentResultSchema } from '../../studio/src/resultSchema'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { jobStatus, type DesktopJobSummary } from './session.ts'

export type ReviewFlushHandle = DurableResultsFlushHandle

export type DisplayedSnapshot = {
  jobId: string
  version: number
  failed: boolean
}

export type DisplayedCutInfo = {
  extractionId: string
  snapshotVersion: number
  feedbackVersion: number
  readOnly: boolean
  historical?: boolean
}

export type ProposedCorrections = {
  key: number
  extractionId: string
  snapshotVersion?: number
  changes: ReadonlyMap<string, ProposedChange>
}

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

type Props = {
  job: DesktopJobSummary
  projectId?: string
  /** Shared keyed reader lifted by Inspector; created internally when omitted (e.g. standalone tests). */
  reader?: DurableReader | null
  /** Shared cell drafts map; created internally when omitted. */
  drafts?: CellDrafts
  initialCut?: SavedReviewCut | null
  /** Explicit mount nonce bumped only when the host navigates to a new cut/live target (not when Results clears its own cut). */
  cutNonce?: number
  parsedDocument?: ParsedDocument | null
  documentRevisionId?: string
  currentSchema?: CurrentResultSchema | null
  onSchema?: () => void
  controlled?: boolean
  readOnly?: boolean
  locked?: boolean
  visible?: boolean
  refreshKey?: number
  headerSlot?: HTMLElement | null
  historySlot?: HTMLElement | null
  historyShown?: boolean
  controls?: ReactNode
  menuItems?: readonly MenuItem[]
  selection: SelectionChannel
  proposed?: ProposedCorrections | null
  nextReview?: { name: string; open: () => void } | null
  extractionSchemaId?: string | null
  onEvidence?: (anchorId: string, occurrenceIds?: readonly string[], link?: EvidenceLink) => void
  onPinnedDocument?: (id: string, source: PinnedExtractionSource | null) => void
  onReviewProgress?: (progress: DurableReviewProgress | null) => void
  onFinalize?: () => void
  onShowResults?: () => void
  onShowHistory?: () => void
  onOpenLatest?: (() => void) | null
  onValueHistory?: (extractionId: string, valueId: string, name: string) => void
  onCompare?: (request: CompareOpenRequest) => void
  onOpenSavedCorrection?: (correction: SavedCorrectionLink) => void
  onDisplayedCut?: (displayed: DisplayedCutInfo | null) => void
  onRegisterFlush?: (handle: ReviewFlushHandle | null) => void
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
  currentSchema = null,
  onSchema,
  controlled = true,
  readOnly = false,
  locked = false,
  visible = true,
  refreshKey = 0,
  headerSlot = null,
  historySlot = null,
  historyShown = false,
  controls = null,
  menuItems,
  selection,
  proposed = null,
  nextReview = null,
  extractionSchemaId = null,
  onEvidence = noopEvidence,
  onPinnedDocument,
  onReviewProgress,
  onFinalize,
  onShowResults,
  onShowHistory,
  onOpenLatest = null,
  onValueHistory,
  onCompare,
  onOpenSavedCorrection,
  onDisplayedCut,
  onRegisterFlush,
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
          key={cutKey}
          attempt={attempt}
          reader={effectiveReader}
          initialCut={initialCut}
          drafts={effectiveDrafts}
          document={parsedDocument}
          documentRevisionId={documentRevisionId ?? job.inputs.sourceRevisionId}
          currentSchema={currentSchema}
          onSchema={onSchema}
          controlled={controlled}
          sourceDocumentName={job.inputs.sourceName}
          onEvidence={onEvidence}
          readOnly={readOnly}
          locked={locked}
          onRegisterFlush={onRegisterFlush}
          onOpenSavedCorrection={onOpenSavedCorrection}
          selection={selection}
          menuItems={menuItems}
          onPinnedDocument={onPinnedDocument}
          onReviewProgress={onReviewProgress}
          onReviewFinalized={onFinalize}
          railOpen={visible}
          historySlot={historySlot}
          headerSlot={headerSlot}
          historyShown={historyShown}
          onShowResults={onShowResults}
          onShowHistory={onShowHistory}
          onOpenLatest={onOpenLatest}
          onValueHistory={onValueHistory}
          onCompare={onCompare}
          projectContextId={projectId}
          extractionSchemaId={extractionSchemaId}
          nextReview={nextReview}
          proposed={proposed}
          onDisplayedCut={onDisplayedCut}
        />
      </div>
    </div>
  )
}
