import { useCallback, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import { withBoxEvidence } from './boxEvidence'
import DocumentMarkdown from './DocumentMarkdown'
import { markValueId } from './durableRailModel'
import type { SourceEvidenceLink } from './evidenceNavigation'
import { useHighlights } from './highlightMachine'
import { MarkdownView } from './MarkdownView'
import { scrollWithinPane } from './scrollWithinPane'
import type { SelectionChannel } from './selectionChannel'
import { useEvidenceOverlays } from './useEvidenceOverlays'
import type { usePdfViewer } from './usePdfViewer'

/** Prefer the chosen part or its correction when one passage supports several values. */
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

export function findMarkdownEvidence(
  container: HTMLElement, selection: SelectionChannel, anchor: ParsedEvidenceAnchor, link?: SourceEvidenceLink,
): HTMLElement | undefined {
  const byAnchor = [...container.querySelectorAll<HTMLElement>('[data-evidence-anchor-id]')]
    .filter(element => element.dataset.evidenceAnchorId === anchor.anchor_id)
  const targetSpanKeys = link?.targetSpans?.map(span => `${span.segment}:${span.start}:${span.end}`) ?? []
  // A table cell or repeated text may be rendered under a different anchor. In that case
  // only an exact target span is evidence. Never jump to the first unrelated passage.
  const matchesSpan = (element: HTMLElement) => {
    const spans = JSON.parse(element.dataset.textSpans ?? '[]') as string[]
    return targetSpanKeys.some(span => spans.includes(span))
  }
  const candidates = byAnchor.length || !targetSpanKeys.length
    ? byAnchor
    : [...container.querySelectorAll<HTMLElement>('[data-evidence-anchor-id][data-text-spans]')].filter(matchesSpan)
  const path = link ? JSON.stringify(link.resultPath) : null
  const keys = new Set(
    path
      ? selection.snapshot().marks?.savedLinks
          .filter(saved =>
            (saved.link.evidenceAnchorId === anchor.anchor_id || targetSpanKeys.length > 0)
            && JSON.stringify(saved.link.resultPath) === path)
          .map(saved => saved.key)
      : [],
  )
  const byKey = candidates.filter(element =>
    (JSON.parse(element.dataset.hoverKeys ?? '[]') as string[]).some(key => keys.has(key)),
  )
  return byKey.find(matchesSpan) ?? byKey[0] ?? candidates.find(matchesSpan) ?? candidates[0]
}

/** Wire both document views to the same selection channel. The host owns the PDF source,
 * any fallback for missing structured text, and when a revision is ready for navigation. */
export function useDocumentEvidence({
  reader, parsedDocument, markdown, extractionId, selection, active, onSelectMark,
  documentView, onView, compareFocusAnchorId, historicalBanner, fallback,
}: {
  reader: ReturnType<typeof usePdfViewer>
  parsedDocument: ParsedDocument | null
  markdown: string | null
  extractionId: string | null
  selection: SelectionChannel
  active: boolean
  onSelectMark?: () => void
  documentView: 'pdf' | 'markdown'
  onView: (view: 'pdf' | 'markdown') => void
  compareFocusAnchorId: string | null
  historicalBanner?: string | null
  fallback?: ReactNode
}) {
  const marks = useSyncExternalStore(selection.subscribe, () => selection.snapshot().marks)
  const selectedMark = marks?.selected ?? null
  const pdfDocument = useMemo(
    () => parsedDocument && marks?.extractionId === extractionId
      ? withBoxEvidence(parsedDocument, marks.savedLinks.map(entry => entry.link))
      : parsedDocument,
    [parsedDocument, marks, extractionId],
  )
  const { marksShown, toggle } = useHighlights(selectedMark)
  const evidenceOverviewRef = useRef<HTMLDivElement>(null)
  const markdownContainerRef = useRef<HTMLDivElement>(null)
  const markdownOverviewRef = useRef<HTMLDivElement>(null)

  const selectMark = useCallback((keys: string[], element?: HTMLElement) => {
    const published = selection.snapshot().marks
    if (!published || published.extractionId !== extractionId) return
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
    containerRef: reader.containerRef,
    viewer: reader.pdfViewer,
    parsedDocument: pdfDocument,
    markdown,
    extractionId,
    selection,
    onSelect: selectMark,
    active,
    marksShown,
    overviewRef: evidenceOverviewRef,
  })

  const selectMarkdownEvidence = useCallback((anchor: ParsedEvidenceAnchor, link?: SourceEvidenceLink) => {
    const container = markdownContainerRef.current
    if (documentView !== 'markdown' || !container) return false
    const mark = findMarkdownEvidence(container, selection, anchor, link)
    if (!mark) return false
    scrollWithinPane(container, mark)
    return true
  }, [documentView, selection])

  const pane = {
    className: 'max-[860px]:mr-[46px]',
    reader,
    marksShown,
    onToggleMarks: toggle,
    onView,
    overlay: <div ref={evidenceOverviewRef} className="evidence-overview" aria-hidden="true" />,
    markdown: documentView === 'markdown' && (
      fallback !== undefined && (!parsedDocument || markdown === null)
        ? <MarkdownView key={reader.currentPage} marksShown={marksShown}>{fallback}</MarkdownView>
        : <>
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
              active={active}
              marksShown={marksShown}
              compareFocusAnchorId={compareFocusAnchorId}
              onSelect={selectMark}
              overviewRef={markdownOverviewRef}
            />
          </MarkdownView>
          <div ref={markdownOverviewRef} className="evidence-overview" style={{ zIndex: 11 }} aria-hidden="true" />
          </>
    ),
  }
  return { pane, selectPdfEvidence, selectMarkdownEvidence }
}
