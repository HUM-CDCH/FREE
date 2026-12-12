import type { ParsedContentBlock, ParsedDocument, TextEvidenceAnchor } from 'extraction/parsed-document'
import { sameCanonicalSpans, sourceEvidenceLinks, type TextSpan } from './evidenceNavigation'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react'
import { markLabel, describeMarks, dimmedAnchors, drawTick, markShown, type RailMarkState } from './useEvidenceOverlays'
import { evidenceColorVars, ownsMark, sharedColor } from './durableRailModel'
import { fieldWords } from './reviewVocabulary'
import { observeEvidenceHover } from './evidenceHover'
import type { SelectionChannel } from './selectionChannel'
import { recordBlockName, recordBlockTag, recordSpans } from './recordBlocks'
import { scrollWithinPane } from './scrollWithinPane'

type SelectMark = (keys: string[], element: HTMLElement) => void
type SavedLink = RailMarkState['savedLinks'][number]
/** `focus`: inside the passage one-by-one dims around. */
type MarkSpan = { start: number; end: number; anchorId: string; keys: string[]; contextKeys: string[]; focus: boolean; canonicalSpansByKey: ReadonlyMap<string, readonly TextSpan[]> }
type TableProjection = { source: string; points: string[]; offsets: number[] }

// A slice can start with a literal U+FEFF inside a cell. It is part of the text.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/** A gridless Surya table can have one tag per line. Its block retains the indentation
 * as well as a tab after each cell and a newline after each row. Recognize only that
 * complete rectangular layout, including in archived documents with no HTML. */
function tablePadding(document: ParsedDocument | null, bytes: Uint8Array) {
  const ids = new Set(document?.diagnostics?.filter(d => d.code === 'table_cell_evidence_unsupported').map(d => d.detail))
  const gaps: { start: number; end: number }[] = []
  if (!ids.size) return gaps
  for (const block of document?.content_stream ?? []) {
    if (block.kind !== 'text' || block.parser !== 'kei-exp' || !ids.has(block.block_id) || !block.markdown_span) continue
    const { start, end } = block.markdown_span
    if (!block.text.startsWith('\n\n') || block.text.endsWith('\n') || end > bytes.length || start < (gaps.at(-1)?.end ?? 0)
      || decoder.decode(bytes.subarray(start, end)) !== block.text) continue
    const rows = block.text.slice(2).split('\t\n\n\n\n')
    const columns = rows[0]!.split('\t\n').length
    if (rows.length < 2 || columns < 2 || rows.some(row =>
      row.split('\t\n').length !== columns || /\t(?!\n)|\t\n\n/.test(row))) continue
    // Hide the two leading LFs. Keep a tab between cells and one LF between rows.
    gaps.push({ start, end: start + 2 })
    for (let at = start + 2; at < end; at++) {
      if (bytes[at] !== 9) continue
      const rowEnd = at + 4 < end && bytes[at + 2] === 10
      gaps.push(rowEnd ? { start: at, end: at + 4 } : { start: at + 1, end: at + 2 })
    }
  }
  return gaps
}

function sameCanonicalMap(a: ReadonlyMap<string, readonly TextSpan[]>, b: ReadonlyMap<string, readonly TextSpan[]>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of a) if (!sameCanonicalSpans(value, b.get(key))) return false
  return true
}

function projectTable(source: string): TableProjection {
  const points = Array.from(source), offsets = [0], encoder = new TextEncoder()
  for (const point of points) offsets.push(offsets.at(-1)! + encoder.encode(point).length)
  return { source, points, offsets }
}

/** Saved offsets count code points in the canonical block, not bytes in its Markdown wrapper.
 * Keep the anchor when that mapping cannot be checked; never search for the value's text. */
function valueMarks(anchor: Pick<TextEvidenceAnchor, 'anchor_id' | 'markdown_span'>, block: ParsedContentBlock | undefined, source: string, links: readonly SavedLink[], projection?: TableProjection, focus = false): MarkSpan[] {
  // kei-exp writes a table's canonical segment text verbatim; its cells have no Markdown spans of their own.
  const table = block?.kind === 'table' && block.parser === 'kei-exp'
  const text = table ? source : block && 'text' in block ? block.text : null
  const prefix = block?.kind === 'heading' ? `${'#'.repeat(block.level)} `
    : block?.kind === 'code' ? `\`\`\`${block.language ?? ''}\n` : ''
  const suffix = block?.kind === 'code' ? '\n```' : ''
  const points = table && projection ? projection.points : text !== null && source === prefix + text + suffix ? Array.from(text) : null
  const encoder = new TextEncoder()
  const offset = (at: number) => anchor.markdown_span.start + (table && projection ? projection.offsets[at]!
    : encoder.encode(prefix + points!.slice(0, at).join('')).length)
  const tableCell = table && anchor.anchor_id.startsWith(`a_${block.block_id.slice(2)}_`)
    ? anchor.anchor_id.slice(`a_${block.block_id.slice(2)}_`.length)
    : null
  const ranges = links.flatMap(({ key, link }) => {
    const located = link.contextOnly ? { textSpans: link.contextSpans ?? [], raw: '' } : link.location ?? (link.grounding && (!('support' in link.grounding) || link.grounding.support === 'literal')
      ? link.grounding : undefined)
    const occGroups = located
      ? [located.textSpans, ...('alternatives' in located && located.alternatives ? located.alternatives : [])]
      : []
    const emitted: { start: number; end: number; key: string; contextOnly: true | undefined; focus: boolean; canonicalSpans?: readonly TextSpan[] }[] = []
    let matchedAny = false
    let fallbackAdded = false
    for (const [occIndex, occSpans] of occGroups.entries()) {
      const spans = occSpans.filter(span => {
        if (!table) return `a_${span.segment}` === anchor.anchor_id
        if (`b_${span.segment}` !== block.block_id) return false
        if (span.cell !== undefined) return span.cell === tableCell
        return occIndex === 0 ? link.evidenceAnchorId === anchor.anchor_id : !occSpans.some(each => each.cell !== undefined)
      })
      if (!spans.length) continue
      matchedAny = true
      const precise = points && spans.every(span => Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)
        && 0 <= span.start && span.start < span.end && span.end <= points.length)
        && (!table || spans.map(span => points.slice(span.start, span.end).join('')).join('') === located?.raw)
      if (precise) {
        for (const span of spans) {
          emitted.push({ start: offset(span.start), end: offset(span.end), key, contextOnly: link.contextOnly, focus: focus && table, canonicalSpans: occSpans })
        }
      } else if (block?.kind !== 'table' && !fallbackAdded) {
        fallbackAdded = true
        emitted.push({ ...anchor.markdown_span, key, contextOnly: link.contextOnly, focus: focus && table })
      }
    }
    if (!matchedAny && block?.kind !== 'table') {
      // Without checked literal offsets a cell cannot be placed safely: the package does not retain cell byte spans.
      emitted.push({ ...anchor.markdown_span, key, contextOnly: link.contextOnly, focus: focus && table })
    }
    return emitted
  })
  // A dimmed passage keeps its whole text clear, as the page keeps its whole box.
  if (focus && !table) ranges.push({ ...anchor.markdown_span, key: '', contextOnly: undefined, focus: true })
  // Partition overlaps so a shared word selects every value it supports, without nested buttons or lost fields.
  const boundaries = [...new Set(ranges.flatMap(span => [span.start, span.end]))].sort((a, b) => a - b)
  const marks: MarkSpan[] = []
  for (let index = 1; index < boundaries.length; index++) {
    const start = boundaries[index - 1]!, end = boundaries[index]!
    const covering = ranges.filter(span => span.start <= start && end <= span.end)
    const keys = [...new Set(covering.filter(span => span.key && !span.contextOnly).map(span => span.key))]
    const contextKeys = [...new Set(covering.filter(span => span.contextOnly).map(span => span.key))]
    const focused = covering.some(span => span.focus)
    if (!keys.length && !contextKeys.length && !focused) continue
    const canonicalSpansByKey = new Map<string, readonly TextSpan[]>()
    for (const span of covering) {
      if (span.key && !span.contextOnly && span.canonicalSpans && !canonicalSpansByKey.has(span.key)) {
        canonicalSpansByKey.set(span.key, span.canonicalSpans)
      }
    }
    const prior = marks.at(-1)
    if (prior?.end === start && prior.focus === focused && prior.keys.length === keys.length && prior.keys.every((key, index) => key === keys[index])
      && prior.contextKeys.length === contextKeys.length && prior.contextKeys.every((key, index) => key === contextKeys[index])
      && sameCanonicalMap(prior.canonicalSpansByKey, canonicalSpansByKey)) prior.end = end
    else marks.push({ start, end, anchorId: anchor.anchor_id, keys, contextKeys, focus: focused, canonicalSpansByKey })
  }
  return marks
}

/**
 * The parsed Markdown in the document pane: a page-shaped text with the rail's values
 * marked at their saved literal spans when they map to the Markdown, else at their anchors (UTF-8 byte offsets).
 * Marks select and light their values as the page's marks do. A running Catalog's record blocks are highlighted at
 * their own lines of text, under the marks. One-by-one fades the text around its passage, as the page's veil does, and
 * `overviewRef`'s strip ticks the marks over the scrollbar, as the PDF's does.
 */
function DocumentMarkdown({ markdown, document, selection, extractionId, active = true, marksShown = true, compareFocusAnchorId = null, onSelect, overviewRef }: {
  markdown: string | null; document: ParsedDocument | null; selection: SelectionChannel; extractionId: string | null
  active?: boolean; marksShown?: boolean; compareFocusAnchorId?: string | null; onSelect: SelectMark; overviewRef?: RefObject<HTMLElement | null>
}) {
  const published = useSyncExternalStore(selection.subscribe, () => selection.snapshot().marks)
  const marks: RailMarkState | null = active && published?.extractionId === extractionId ? published : null
  // Results republishes descriptions and links on selection; only the UTF-8 encoding survives those updates.
  const bytes = useMemo(() => new TextEncoder().encode(markdown ?? ''), [markdown])
  const padding = useMemo(() => tablePadding(document, bytes), [document, bytes])
  const root = useRef<HTMLPreElement>(null)
  const describe = marks?.describe, savedLinks = marks?.savedLinks
  const shown = markShown(marksShown, false) ? marks?.records : undefined
  const records = useMemo(() => document && shown?.length ? recordSpans(document, bytes, shown) : [], [document, bytes, shown])
  const followed = useSyncExternalStore(selection.subscribe, () => selection.snapshot().dim)
  const anchorsById = useMemo(() => new Map((document?.evidence_index.anchors ?? []).map(anchor => [anchor.anchor_id, anchor])), [document])
  // One-by-one's dimming goes with the marks Results publishes: the shown Extraction's only, while they show.
  const focused = new Set(dimmedAnchors(marks ? followed : null, anchorsById).map(anchor => anchor.anchor_id))
  const compareFocus = !active ? compareFocusAnchorId : null
  // Reveal an explicitly focused passage from Compare inside the Markdown scroller.
  useLayoutEffect(() => {
    if (!compareFocus) return
    const text = root.current
    const container = text?.parentElement
    if (!text || !container) return
    const target = [...text.querySelectorAll<HTMLElement>('[data-evidence-anchor-id]')]
      .find(element => element.dataset.evidenceAnchorId === compareFocus)
    if (target) scrollWithinPane(container, target)
  }, [compareFocus, markdown])
  // Ticks from the marks as laid out: placed when the marks change, and again when the pane's width rewraps the text.
  const paintTicks = useRef(() => {})
  useLayoutEffect(() => {
    const overview = overviewRef?.current, text = root.current, pane = text?.parentElement
    if (!overview || !text || !pane) return
    const paint = () => {
      overview.replaceChildren()
      const height = pane.scrollHeight, top = pane.getBoundingClientRect().top - pane.scrollTop
      if (height <= 0) return
      for (const mark of text.querySelectorAll<HTMLElement>('[data-hover-keys]')) {
        const keys = JSON.parse(mark.dataset.hoverKeys!) as string[]
        if (!keys.length) continue
        const box = mark.getBoundingClientRect(), tick = window.document.createElement('div')
        drawTick(tick, keys, marks, (box.top - top) / height, box.height / height, mark.classList.contains('current'))
        overview.append(tick)
      }
    }
    paintTicks.current = paint
    paint()
    return () => { paintTicks.current = () => {}; overview.replaceChildren() }
  }, [overviewRef, marks, marksShown, followed, markdown, document])
  useEffect(() => {
    const text = root.current
    if (!text || typeof ResizeObserver === 'undefined') return
    let width = text.clientWidth
    const resized = new ResizeObserver(() => {
      if (text.clientWidth === width) return
      width = text.clientWidth
      paintTicks.current()
    })
    resized.observe(text)
    return () => resized.disconnect()
  }, [markdown])
  useLayoutEffect(() => observeEvidenceHover(selection, [root.current, overviewRef?.current]))
  // Reveal the retained selection on mount; later clicks scroll only their destination pane.
  useLayoutEffect(() => {
    if (!selection.snapshot().marks?.selected) return
    const mark = root.current?.querySelector<HTMLElement>('[aria-current="true"]')
    const container = root.current?.parentElement
    if (container && mark) scrollWithinPane(container, mark)
  }, [selection, markdown])
  if (!markdown) return (
    <div className="mx-auto max-w-[34ch] pt-16 text-center">
      <p className="m-0 text-content font-semibold text-ink">Markdown unavailable</p>
      <p className="mt-1.5 mb-0 text-compact leading-snug text-ink-muted">Parsed Markdown has not been received for this source document.</p>
    </div>
  )
  const decode = (start: number, end: number) => decoder.decode(bytes.subarray(start, end))
  const linksByAnchor = new Map<string, SavedLink[]>()
  const addLinkForAnchor = (anchorId: string, saved: SavedLink) => {
    const links = linksByAnchor.get(anchorId) ?? []
    links.push(saved)
    linksByAnchor.set(anchorId, links)
  }
  for (const saved of savedLinks ?? []) {
    if (saved.link.precision === 'input') continue
    const expandedLinks = sourceEvidenceLinks(saved.link, anchorsById)
    addLinkForAnchor(saved.link.evidenceAnchorId, saved)
    for (const expanded of expandedLinks.slice(1)) {
      const existing = linksByAnchor.get(expanded.evidenceAnchorId)
      if (existing?.some(each => each.key === saved.key && Boolean(each.link.contextOnly) === Boolean(expanded.contextOnly))) continue
      addLinkForAnchor(expanded.evidenceAnchorId, { ...saved, link: expanded })
    }
  }
  const blocks = new Map((document?.content_stream ?? []).map(block => [block.block_id, block]))
  const anchors = document?.evidence_index.anchors ?? []
  const textSpans = anchors.filter((anchor): anchor is TextEvidenceAnchor => anchor.kind === 'text' && (linksByAnchor.has(anchor.anchor_id) || focused.has(anchor.anchor_id) || anchor.anchor_id === compareFocus))
    .sort((a, b) => a.markdown_span.start - b.markdown_span.start)
    .filter((anchor, index, all) => index === 0 || anchor.markdown_span.start >= all[index - 1]!.markdown_span.end)
    .flatMap(anchor => valueMarks(anchor, blocks.get(anchor.block_id), decode(anchor.markdown_span.start, anchor.markdown_span.end), linksByAnchor.get(anchor.anchor_id) ?? [], undefined, focused.has(anchor.anchor_id) || anchor.anchor_id === compareFocus))
  const tables = new Map((document?.content_stream ?? []).flatMap(block => block.kind === 'table' ? [[block.table_id, block] as const] : []))
  // Convert each linked table once, rather than copying its full text again for every cell.
  const projections = new Map<string, TableProjection>()
  const cellSpans = anchors.flatMap(anchor => {
    if (anchor.kind !== 'table_cell') return []
    const links = linksByAnchor.get(anchor.anchor_id)
    const isCompareCell = anchor.anchor_id === compareFocus
    const block = tables.get(anchor.logical_table_id)
    const span = block?.markdown_span
    if ((!links && !isCompareCell) || !block || block.parser !== 'kei-exp' || !span) return []
    let projection = projections.get(block.table_id)
    if (!projection) {
      projection = projectTable(decode(span.start, span.end))
      projections.set(block.table_id, projection)
    }
    return valueMarks({ anchor_id: anchor.anchor_id, markdown_span: span }, block, projection.source, links ?? [], projection, focused.has(anchor.anchor_id) || isCompareCell)
  })
  const spans = [...textSpans, ...cellSpans].sort((a, b) => a.start - b.start)
  const dimmed = focused.size > 0 && spans.some(span => span.focus)
  // As on the page, the passage is outlined only when no selected mark already shows where it is.
  const outlined = (dimmed || Boolean(compareFocus)) && !spans.some(span => span.focus && span.keys.some(key => marks?.selected != null && ownsMark(marks.selected, key)))
  const parts: React.ReactNode[] = []
  let at = 0, record = 0, gap = 0
  // Keep the original text nodes and byte ranges even when an evidence mark splits the table.
  const display = (from: number, to: number) => {
    if (gap >= padding.length || padding[gap]!.start >= to) return decode(from, to)
    const visible: React.ReactNode[] = []
    for (; gap < padding.length && padding[gap]!.start < to; gap++) {
      const { start, end } = padding[gap]!
      const left = Math.max(start, from), right = Math.min(end, to)
      if (left < right) {
        visible.push(decode(from, left), <span hidden key={left}>{decode(left, right)}</span>)
        from = right
      }
      if (end > to) break
    }
    visible.push(decode(from, to))
    return visible
  }
  /** The text of these bytes, each record block's part of it in its highlight; asked for in reading order. */
  const highlighted = (from: number, to: number) => {
    const pieces: React.ReactNode[] = []
    for (; record < records.length && records[record]!.from < to; record += 1) {
      const span = records[record]!, start = Math.max(span.from, from), end = Math.min(span.to, to)
      if (end > start) {
        pieces.push(display(from, start), <span key={`record:${start}`} role="group" aria-label={recordBlockName(span.state, span.labels)}
          className={`record-block evidence-mark ${span.state}`}
          data-record-label={start === span.from && (span.first || span.labels.length > 1) ? recordBlockTag(span.labels) : undefined}>{display(start, end)}</span>)
        from = end
      }
      // The rest of it lies in the text asked for next.
      if (span.to > to) break
    }
    pieces.push(display(from, to))
    return pieces
  }
  for (const span of spans) {
    if (span.start < at) continue
    if (span.end > bytes.length) break
    parts.push(...highlighted(at, span.start))
    const keys = span.keys.filter(key => describe?.has(key))
    const described = describeMarks(keys, describe)
    const selected = marks?.selected != null && keys.some(key => ownsMark(marks.selected!, key))
    const currentIdx = marks?.currentOccurrence ?? 0
    const matchOccurrence = (key: string) => {
      const forKey = marks?.occurrences?.filter(occ => occ.key === key) ?? []
      if (forKey.length < 2) return undefined
      const cs = span.canonicalSpansByKey.get(key)
      const bySpan = cs ? forKey.filter(occ => sameCanonicalSpans(occ.spans, cs)) : []
      const matching = bySpan.length ? bySpan : forKey.filter(occ => occ.anchorId === span.anchorId)
      const isSelectedKey = marks?.selected != null && ownsMark(marks.selected, key)
      return (isSelectedKey ? matching.find(occ => occ.index === currentIdx) : undefined) ?? matching[0]
    }
    const infos = described.map(({ key, info }) => {
      const occ = matchOccurrence(key)
      return occ ? { ...info, occurrence: { index: occ.index, total: occ.total } } : info
    })
    const current = selected && keys.filter(key => ownsMark(marks!.selected!, key)).some(key => {
      const forKey = marks?.occurrences?.filter(occ => occ.key === key) ?? []
      if (forKey.length < 2) return true
      const cs = span.canonicalSpansByKey.get(key)
      return forKey.some(occ => occ.index === currentIdx
        && (cs ? sameCanonicalSpans(occ.spans, cs) : occ.anchorId === span.anchorId))
    })
    const textSpanKeys = [...new Set([...span.canonicalSpansByKey.values()].flat().map(each => `${each.segment}:${each.start}:${each.end}`))]
    const contextSelected = marks?.selected != null && span.contextKeys.some(key => ownsMark(marks.selected!, key))
    const text = highlighted(span.start, span.end)
    const passage = span.focus ? ` evidence-focus${outlined ? ' parsed-evidence-focus' : ''}` : ''
    // A selected value's attribution context is outlined as the page outlines it.
    parts.push(!keys.length && span.contextKeys.length ? <span key={span.start} data-evidence-anchor-id={span.anchorId}
      title={contextSelected ? 'Attribution context' : undefined}
      className={`${contextSelected ? 'parsed-evidence-focus' : ''}${passage}`.trim() || undefined}>{text}</span>
      : !keys.length && !span.keys.length ? <span key={span.start} data-evidence-anchor-id={span.anchorId} className={passage.trim()}>{text}</span>
      : !markShown(marksShown, selected) ? <span key={span.start} data-evidence-anchor-id={span.anchorId} data-hover-keys={JSON.stringify(keys)} className={passage.trim() || undefined}>{text}</span>
      : keys.length === 0 ? <span key={span.start} className={`evidence-mark${passage}`} style={{ border: 0, cursor: 'auto' }}>{text}</span>
      : <button key={span.start} type="button" style={evidenceColorVars(sharedColor(infos.map(info => info.color)))}
        className={`evidence-mark ${infos.some(info => info.style === 'preview') ? 'preview' : infos[0]!.style}${infos.every(info => info.word) ? ' decided' : ''}${selected ? ' selected' : ''}${current ? ' current' : ''}${passage} whitespace-pre-wrap text-left font-mono`}
        data-evidence-anchor-id={span.anchorId} data-hover-keys={JSON.stringify(keys)}
        data-text-spans={textSpanKeys.length ? JSON.stringify(textSpanKeys) : undefined} aria-label={markLabel(infos)}
        data-name={[...new Set(infos.map(info => fieldWords(info.name)))].join(', ')} aria-current={current || undefined}
        onClick={event => onSelect(keys, event.currentTarget)} onMouseMove={() => selection.hover(keys)} onMouseLeave={() => selection.hover(null)}>{text}</button>)
    at = span.end
  }
  parts.push(...highlighted(at, bytes.length))
  return <pre ref={root} aria-label="Parsed Markdown" className={`${dimmed ? 'evidence-dimmed ' : ''}mx-auto m-0 w-[calc(100%-2rem)] max-w-[724px] rounded-control bg-surface px-5 py-8 sm:px-10 font-mono text-secondary whitespace-pre-wrap text-ink shadow-page`}>
    {parts}
  </pre>
}

export default memo(DocumentMarkdown)
