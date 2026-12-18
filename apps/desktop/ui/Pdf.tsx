import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { EvidenceLink } from 'extraction/durable-types'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import DocumentMarkdown from '../../studio/src/DocumentMarkdown'
import DocumentPane from '../../studio/src/DocumentPane'
import { markValueId } from '../../studio/src/durableRailModel'
import { useHighlights } from '../../studio/src/highlightMachine'
import { MarkdownText, MarkdownView } from '../../studio/src/MarkdownView'
import { scrollWithinPane } from '../../studio/src/scrollWithinPane'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { Button } from '../../studio/src/ui'
import { useEvidenceOverlays } from '../../studio/src/useEvidenceOverlays'
import { usePdfViewer } from '../../studio/src/usePdfViewer'
import 'pdfjs-dist/web/pdf_viewer.css'
import '../../studio/src/pdf-viewer.css'
import { call, readPdf } from './native.ts'

export type EvidenceJumpRequest = {
  seq: number
  anchor: ParsedEvidenceAnchor
  link?: EvidenceLink & { targetSpans?: readonly { segment: string; start: number; end: number }[] }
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

/**
 * Picks the target value/part/correction key when a PDF or Markdown mark supports several values,
 * matching Studio's `selectMark` priority (active selection > sibling part > correction > first key).
 */
export function selectEvidenceMarkKey(keys: readonly string[], selected: string | null | undefined): string | null {
  const value = selected ? markValueId(selected) : null
  if (selected && keys.includes(selected)) return selected
  if (value) {
    const part = keys.find(each => each.startsWith(`${value}#[`))
    if (part) return part
    const correction = keys.find(each => each === `${value}#correction`)
    if (correction) return correction
  }
  return keys[0] ?? null
}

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
  const { containerRef, pdfViewer, loadState, currentPage } = reader

  const selectedMark = useSyncExternalStore(selection.subscribe, () => selection.snapshot().marks?.selected ?? null)
  const { marksShown, toggle } = useHighlights(selectedMark)
  const [documentView, setDocumentView] = useState<'pdf' | 'markdown'>('pdf')
  const [compareFocusAnchorId, setCompareFocusAnchorId] = useState<string | null>(null)

  const evidenceOverviewRef = useRef<HTMLDivElement>(null)
  const markdownContainerRef = useRef<HTMLDivElement>(null)
  const markdownOverviewRef = useRef<HTMLDivElement>(null)

  const selectMark = useCallback((keys: string[], element?: HTMLElement) => {
    const published = selection.snapshot().marks
    if (!published || (extractionId && published.extractionId !== extractionId)) return
    const key = selectEvidenceMarkKey(keys, published.selected)
    if (!key) return
    onSelectMark?.()
    const occurrenceId = element?.dataset.occurrenceId
    const anchorId = element?.dataset.evidenceAnchorId ?? element?.dataset.valueAnchorId
    const textSpans = element?.dataset.textSpans
    selection.select(
      key,
      false,
      published.extractionId,
      keys,
      (occurrenceId || anchorId || textSpans)
        ? {
            ...(occurrenceId ? { occurrenceId } : {}),
            ...(anchorId ? { anchorId } : {}),
            ...(textSpans ? { textSpans } : {}),
          }
        : undefined,
    )
  }, [selection, extractionId, onSelectMark])

  const selectPdfEvidence = useEvidenceOverlays({
    containerRef,
    viewer: pdfViewer,
    parsedDocument,
    markdown,
    extractionId,
    selection,
    onSelect: selectMark,
    active: railOpen && resultsActive,
    marksShown,
    overviewRef: evidenceOverviewRef,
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
      return
    }
    setCompareFocusAnchorId(null)
    const container = markdownContainerRef.current
    if (documentView === 'markdown' && parsedDocument && markdown !== null && container) {
      const byAnchor = [...container.querySelectorAll<HTMLElement>('[data-evidence-anchor-id]')]
        .filter(element => element.dataset.evidenceAnchorId === anchor.anchor_id)
      const targetSpanKeys = link?.targetSpans?.map(span => `${span.segment}:${span.start}:${span.end}`) ?? []
      const candidates = byAnchor.length || !targetSpanKeys.length
        ? byAnchor
        : [...container.querySelectorAll<HTMLElement>('[data-evidence-anchor-id][data-text-spans]')]
      const path = link ? JSON.stringify(link.resultPath) : null
      const keys = new Set(
        path
          ? selection.snapshot().marks?.savedLinks
              .filter(saved =>
                (saved.link.evidenceAnchorId === anchor.anchor_id || (targetSpanKeys.length > 0 && saved.link.resultPath))
                && JSON.stringify(saved.link.resultPath) === path)
              .map(saved => saved.key)
          : [],
      )
      const byKey = candidates.filter(element =>
        (JSON.parse(element.dataset.hoverKeys ?? '[]') as string[]).some(key => keys.has(key)),
      )
      const matched = (targetSpanKeys.length > 0
        ? byKey.find(element => {
            const spans = element.dataset.textSpans ? JSON.parse(element.dataset.textSpans) as string[] : []
            return targetSpanKeys.some(span => spans.includes(span))
          })
        : undefined) ?? byKey[0] ?? candidates[0]
      if (matched) {
        lastHandledSeqRef.current = evidenceRequest.seq
        scrollWithinPane(container, matched)
        return
      }
    }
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
  }, [evidenceRequest, id, documentView, parsedDocument, markdown, pdfViewer, loadState.status, selection, selectPdfEvidence])

  const hasStructuredMarkdown = parsedDocument !== null && markdown !== null

  return (
    <DocumentPane
      className="max-[860px]:mr-[46px]"
      reader={reader}
      marksShown={marksShown}
      onToggleMarks={toggle}
      overlay={<div ref={evidenceOverviewRef} className="evidence-overview" aria-hidden="true" />}
      onView={setDocumentView}
      markdown={documentView === 'markdown' && (
        hasStructuredMarkdown ? (
          <>
            <MarkdownView ref={markdownContainerRef} marksShown={marksShown}>
              {historicalBanner && (
                <p role="status" className="mb-3 rounded-control border border-line bg-surface-muted px-3 py-1.5 text-compact text-ink-muted">
                  {historicalBanner}
                </p>
              )}
              <DocumentMarkdown
                markdown={markdown}
                document={parsedDocument}
                selection={selection}
                extractionId={extractionId}
                active={railOpen && resultsActive}
                marksShown={marksShown}
                compareFocusAnchorId={railOpen && compareActive ? compareFocusAnchorId : null}
                onSelect={selectMark}
                overviewRef={markdownOverviewRef}
              />
            </MarkdownView>
            <div ref={markdownOverviewRef} className="evidence-overview" style={{ zIndex: 11 }} aria-hidden="true" />
          </>
        ) : (
          <MarkdownView key={currentPage} marksShown={marksShown}>
            {loadState.status === 'ready' && (
              <LocalMarkdownFallback id={id} page={currentPage} pageCount={loadState.pageCount} />
            )}
          </MarkdownView>
        )
      )}
    />
  )
}
