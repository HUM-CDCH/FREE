import { useEffect, useMemo, useRef, useState } from 'react'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import DocumentPane from '../../studio/src/DocumentPane'
import type { SourceEvidenceLink } from '../../studio/src/evidenceNavigation'
import { MarkdownText } from '../../studio/src/MarkdownView'
import { useDocumentEvidence } from '../../studio/src/useDocumentEvidence'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { Button } from '../../studio/src/ui'
import { usePdfViewer } from '../../studio/src/usePdfViewer'
import 'pdfjs-dist/web/pdf_viewer.css'
import '../../studio/src/pdf-viewer.css'
import { call, readPdf } from './native.ts'

export type EvidenceJumpRequest = {
  seq: number
  anchor: ParsedEvidenceAnchor
  link?: SourceEvidenceLink
  /** True when initiated from ExtractionCompareView (keeps text anchors inside Markdown when possible). */
  compare?: boolean
  /** Target source revision ID; PDF jumps wait until this revision's PDF viewer is loaded and ready. */
  sourceRevisionId?: string | null
}

/**
 * Determines whether a PDF evidence jump can execute now or must wait for the target revision's
 * PDF viewer to mount and finish loading (`loadStatus === 'ready'`).
 */
export function canHandlePdfEvidenceJump(input: {
  request: Pick<EvidenceJumpRequest, 'sourceRevisionId'>
  displayedId: string
  documentView: 'pdf' | 'markdown'
  hasViewer: boolean
  loadStatus: 'loading' | 'ready' | 'error'
}): 'execute' | 'wait' | 'drop' {
  const { request, displayedId, documentView, hasViewer, loadStatus } = input
  if (request.sourceRevisionId && request.sourceRevisionId !== displayedId) return 'wait'
  if (loadStatus === 'error') return 'drop'
  if (documentView !== 'pdf' || !hasViewer || loadStatus !== 'ready') return 'wait'
  return 'execute'
}

type FallbackPage = { page: number; pageCount: number; markdown: string; complete: boolean }

function LocalMarkdownFallback({ id, page, pageCount }: { id: string; page: number; pageCount: number }) {
  const [data, setData] = useState<FallbackPage | null>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let current = true
    call<FallbackPage>('markdown', { id, page }).then(
      result => { if (current) setData(result?.page === page && result.pageCount === pageCount ? result : null) },
      () => { if (current) setData(null) },
    )
    return () => { current = false }
  }, [id, page, pageCount, attempt])
  if (data === undefined) return <p role="status" className="text-center text-secondary">Opening Markdown…</p>
  if (!data) return <div role="alert" className="space-y-2 text-center text-secondary">
    <p>Could not open Markdown for this page.</p>
    <Button onClick={() => { setData(undefined); retry(attempt + 1) }}>Retry</Button>
  </div>
  return <>
    {!data.complete && <p role="status" className="mb-2 text-center text-secondary text-ink">Page {page} is incomplete.</p>}
    {data.markdown ? <MarkdownText>{data.markdown}</MarkdownText> : <p className="text-center text-secondary text-ink-muted">No text on this page.</p>}
  </>
}

export { selectEvidenceMarkKey } from '../../studio/src/useDocumentEvidence'

export type PdfProps = {
  id: string
  parsedDocument?: ParsedDocument | null
  markdown?: string | null
  historicalBanner?: string | null
  extractionId?: string | null
  selection: SelectionChannel
  railOpen: boolean
  resultsActive?: boolean
  compareActive?: boolean
  evidenceRequest?: EvidenceJumpRequest | null
  onSelectMark?: () => void
}

export default function Pdf({
  id,
  parsedDocument = null,
  markdown = null,
  historicalBanner = null,
  extractionId = null,
  selection,
  railOpen,
  resultsActive = false,
  compareActive = false,
  evidenceRequest = null,
  onSelectMark,
}: PdfProps) {
  const source = useMemo(() => ({
    read: async () => ({ data: await readPdf(id), useWorkerFetch: false, useWasm: false, useSystemFonts: true }),
    failure: () => 'Unable to open the local PDF.',
    annotations: true,
  }), [id])
  const reader = usePdfViewer(source)
  const { pdfViewer, loadState, currentPage } = reader
  const [documentView, setDocumentView] = useState<'pdf' | 'markdown'>('pdf')
  const [compareFocusAnchorId, setCompareFocusAnchorId] = useState<string | null>(null)

  const { pane, selectPdfEvidence, selectMarkdownEvidence } = useDocumentEvidence({
    reader, parsedDocument, markdown, extractionId, selection, onSelectMark, historicalBanner,
    documentView, onView: setDocumentView, active: railOpen && resultsActive,
    compareFocusAnchorId: railOpen && compareActive ? compareFocusAnchorId : null,
    fallback: loadState.status === 'ready' && (
      <LocalMarkdownFallback id={id} page={currentPage} pageCount={loadState.pageCount} />
    ),
  })

  useEffect(() => {
    if (!compareActive) setCompareFocusAnchorId(null)
  }, [compareActive])

  const lastHandledSeqRef = useRef<number | null>(null)
  useEffect(() => {
    if (!evidenceRequest || evidenceRequest.seq === lastHandledSeqRef.current) return
    const { anchor, link, compare, sourceRevisionId } = evidenceRequest
    if (sourceRevisionId && sourceRevisionId !== id) return
    if (compare) {
      if (
        documentView === 'markdown'
        && parsedDocument
        && markdown !== null
        && anchor.kind === 'text'
        && parsedDocument.evidence_index.anchors.some(entry => entry.anchor_id === anchor.anchor_id)
      ) {
        lastHandledSeqRef.current = evidenceRequest.seq
        setCompareFocusAnchorId(anchor.anchor_id)
        return
      }
    } else if (selectMarkdownEvidence(anchor, link)) {
      lastHandledSeqRef.current = evidenceRequest.seq
      return
    }
    setCompareFocusAnchorId(null)
    if (documentView === 'markdown') {
      setDocumentView('pdf')
      return
    }
    const readiness = canHandlePdfEvidenceJump({
      request: evidenceRequest,
      displayedId: id,
      documentView,
      hasViewer: pdfViewer !== null,
      loadStatus: loadState.status,
    })
    if (readiness === 'wait') return
    lastHandledSeqRef.current = evidenceRequest.seq
    if (readiness === 'execute') selectPdfEvidence(anchor, link)
  }, [evidenceRequest, id, documentView, parsedDocument, markdown, pdfViewer, loadState.status, selectMarkdownEvidence, selectPdfEvidence])

  return <DocumentPane {...pane} />
}
