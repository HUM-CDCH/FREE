import {
  segmentPage,
  type ParsedEvidenceAnchor,
  type ParsedDocument,
  type ProducerObservation,
  type TextProducerObservation,
} from 'extraction/parsed-document'
import type { EvidenceLink } from 'extraction/durable-types'

export type TextSpan = NonNullable<EvidenceLink['location']>['textSpans'][number]
export type EvidenceOccurrence = TextProducerObservation | ProducerObservation
export type SourceEvidenceLink = EvidenceLink & {
  contextOnly?: true
  targetSpans?: readonly TextSpan[]
}

export type ValueOccurrence = Readonly<{
  index: number
  total: number
  anchorId: string
  occurrenceId?: string
  pageNumber: number | null
  spans?: readonly TextSpan[]
  link: SourceEvidenceLink
}>

export function anchorOccurrences(anchor: ParsedEvidenceAnchor): EvidenceOccurrence[] {
  return anchor.producer_observations
}

function boxInsideOccurrence(
  document: ParsedDocument,
  occurrence: EvidenceOccurrence,
  box: { x0: number; y0: number; x1: number; y1: number },
): boolean {
  const bbox = verifiedEvidenceBbox(document, occurrence)
  return Boolean(bbox && box.x0 >= bbox.x0 - 2 && box.y0 >= bbox.y0 - 2 && box.x1 <= bbox.x1 + 2 && box.y1 <= bbox.y1 + 2)
}

function tableCellsForSegment(document: ParsedDocument, segment: string) {
  const block = document.content_stream.find(each => each.kind === 'table' && each.block_id === `b_${segment}`)
  const table = block?.kind === 'table' ? document.tables.find(each => each.table_id === block.table_id) : undefined
  const anchors = document.evidence_index.anchors.filter(anchor =>
    anchor.kind === 'table_cell'
    && (table ? anchor.logical_table_id === table.table_id : anchor.anchor_id.startsWith(`a_${segment}_`)))
  const anchorsById = new Map(anchors.map(anchor => [anchor.anchor_id, anchor]))
  const ranges: { anchorId: string; start: number; end: number; text: string }[] = []
  if (table) {
    const byRow = new Map<number, typeof table.cells[number][]>()
    for (const cell of table.cells) {
      const row = byRow.get(cell.row) ?? []
      row.push(cell)
      byRow.set(cell.row, row)
    }
    const rows = [...byRow.entries()].sort(([a], [b]) => a - b)
    let cursor = 0
    for (const [rowIdx, [, cells]] of rows.entries()) {
      cells.sort((a, b) => a.column - b.column)
      for (const [colIdx, cell] of cells.entries()) {
        if (colIdx > 0) cursor += 1
        const length = Array.from(cell.text).length
        ranges.push({ anchorId: cell.evidence_anchor_id, start: cursor, end: cursor + length, text: cell.text })
        cursor += length
      }
      if (rowIdx < rows.length - 1) cursor += 1
    }
  }
  return { anchors, anchorsById, ranges }
}

function resolveTableCellAnchor(
  document: ParsedDocument,
  link: EvidenceLink,
  segment: string,
  start: number,
  end: number,
): string | null {
  const { anchors, anchorsById, ranges } = tableCellsForSegment(document, segment)
  if (!anchors.length) return null
  if (ranges.length > 0) {
    let delta = 0
    const primary = ranges.find(each => each.anchorId === link.evidenceAnchorId)
    const primarySpan = (link.location?.textSpans ?? link.grounding?.textSpans)?.find(each => each.segment === segment)
    if (primary && primarySpan && !(primary.start <= primarySpan.start && primarySpan.end <= primary.end)) {
      const raw = link.location?.raw ?? link.grounding?.raw
      const inCell = raw ? primary.text.indexOf(raw) : -1
      if (inCell >= 0) delta = primarySpan.start - (primary.start + Array.from(primary.text.slice(0, inCell)).length)
    }
    const matched = ranges.find(each => each.start + delta <= start && end <= each.end + delta)
    if (matched && anchorsById.has(matched.anchorId)) return matched.anchorId
  }
  const boxes = link.alternativeBoxes?.filter(group => group.segment === segment).flatMap(group => group.boxes) ?? []
  for (const box of boxes) {
    const owner = anchors.find(anchor => anchor.anchor_id !== link.evidenceAnchorId
      && anchorOccurrences(anchor).some(occ => boxInsideOccurrence(document, occ, box)))
    if (owner) return owner.anchor_id
  }
  return null
}

/** A continued or repeated value keeps its primary precision and locates its other source segments by their canonical anchors,
 *  preserving matching `alternativeBoxes` on each secondary segment (including sibling table cells). */
export function sourceEvidenceLinks(
  link: EvidenceLink,
  anchors: Pick<ReadonlySet<string>, 'has'>,
  document?: ParsedDocument | null,
): SourceEvidenceLink[] {
  const links: SourceEvidenceLink[] = [link]
  if (link.precision === 'input' && !link.contextSpans?.length) return links
  if (link.precision !== 'input') {
    const spanGroups = [
      ...(link.location?.textSpans ? [link.location.textSpans] : []),
      ...(link.location?.alternatives ?? []),
      ...(link.grounding?.textSpans ? [link.grounding.textSpans] : []),
      ...(link.grounding?.alternatives ?? []),
    ]
    for (const group of spanGroups) {
      for (const span of group) {
        const { segment, start, end } = span
        const id = `a_${segment}`
        const altBoxes = link.alternativeBoxes
          ?.filter(alt => alt.segment === segment)
          .flatMap(alt => alt.boxes)
        if (link.evidenceAnchorId === id || link.evidenceAnchorId.startsWith(`${id}_`) || !anchors.has(id)) {
          if (document && (link.evidenceAnchorId.startsWith(`${id}_`) || !anchors.has(id))) {
            const cellId = resolveTableCellAnchor(document, link, segment, start, end)
            if (cellId && cellId !== link.evidenceAnchorId && anchors.has(cellId)
              && !links.some(each => each.evidenceAnchorId === cellId)) {
              const cellAnchor = document.evidence_index.anchors.find(each => each.anchor_id === cellId)
              const cellBoxes = cellAnchor && altBoxes?.length
                ? altBoxes.filter(box => anchorOccurrences(cellAnchor).some(occ => boxInsideOccurrence(document, occ, box)))
                : []
              links.push({
                ...link,
                evidenceAnchorId: cellId,
                precision: 'cell',
                valueBoxes: cellBoxes.length ? cellBoxes : (altBoxes?.length && !cellAnchor ? altBoxes : undefined),
                alternativeBoxes: undefined,
                targetSpans: group,
              })
            }
          }
          continue
        }
        if (links.some(each => each.evidenceAnchorId === id)) continue
        links.push({
          ...link,
          evidenceAnchorId: id,
          precision: 'segment',
          valueBoxes: altBoxes?.length ? altBoxes : undefined,
          alternativeBoxes: undefined,
        })
      }
    }
    if (document && link.alternativeBoxes?.length) {
      for (const altGroup of link.alternativeBoxes) {
        const { anchors: cellAnchors } = tableCellsForSegment(document, altGroup.segment)
        if (!cellAnchors.length) continue
        const byCell = new Map<string, typeof altGroup.boxes[number][]>()
        for (const box of altGroup.boxes) {
          const owner = cellAnchors.find(anchor => anchor.anchor_id !== link.evidenceAnchorId
            && anchorOccurrences(anchor).some(occ => boxInsideOccurrence(document, occ, box)))
          if (!owner || !anchors.has(owner.anchor_id)) continue
          const list = byCell.get(owner.anchor_id) ?? []
          list.push(box)
          byCell.set(owner.anchor_id, list)
        }
        for (const [cellId, boxes] of byCell) {
          if (links.some(each => each.evidenceAnchorId === cellId)) continue
          links.push({
            ...link,
            evidenceAnchorId: cellId,
            precision: 'cell',
            valueBoxes: boxes,
            alternativeBoxes: undefined,
          })
        }
      }
    }
  }
  for (const { segment } of link.contextSpans ?? []) {
    const id = `a_${segment}`
    // A record's context often shares the value's own segment: it is drawn beside the value's marks, never folded into them.
    if (!anchors.has(id) || links.some(each => each.contextOnly && each.evidenceAnchorId === id)) continue
    // Context locates attribution; the primary value's highlights do not belong on it.
    links.push({
      ...link,
      contextOnly: true,
      evidenceAnchorId: id,
      precision: 'segment',
      valueBoxes: undefined,
      alternativeBoxes: undefined,
      location: undefined,
      grounding: undefined,
    })
  }
  return links
}

type RawOccurrence = {
  anchorId: string
  occurrenceId?: string
  pageNumber: number | null
  spans?: readonly TextSpan[]
  link: SourceEvidenceLink
  blockIdx: number
  row: number
  col: number
  start: number
  y0: number
  x0: number
}

/** Valid occurrences for a saved value/part in document order, deduplicated across links and alternatives. */
export function valueOccurrences(
  document: ParsedDocument | null,
  links: readonly (EvidenceLink & { occurrenceIds?: readonly string[] })[],
): ValueOccurrence[] {
  if (!document || !links.length) return []
  const anchorsById = new Map(document.evidence_index.anchors.map(anchor => [anchor.anchor_id, anchor]))
  const blockIndexById = new Map(document.content_stream.map((block, index) => [block.block_id, index]))
  const tableBlockIndexById = new Map(
    document.content_stream.flatMap((block, index) => block.kind === 'table' ? [[block.table_id, index] as const] : []),
  )
  const positionOf = (anchor: ParsedEvidenceAnchor) => anchor.kind === 'text'
    ? { blockIdx: blockIndexById.get(anchor.block_id) ?? Number.POSITIVE_INFINITY, row: -1, col: -1 }
    : { blockIdx: tableBlockIndexById.get(anchor.logical_table_id) ?? Number.POSITIVE_INFINITY, row: anchor.canonical_row, col: anchor.canonical_column }

  const raw: RawOccurrence[] = []
  const seen = new Set<string>()
  const push = (item: RawOccurrence) => {
    const key = item.spans?.length
      ? item.spans.map(span => `${span.segment}:${span.start}:${span.end}`).join(',')
      : `${item.anchorId}:${item.occurrenceId ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    raw.push(item)
  }

  for (const link of links) {
    if (link.precision === 'input' || (link as SourceEvidenceLink).contextOnly) continue
    const expanded = sourceEvidenceLinks(link, anchorsById, document)
    const occGroups = link.location
      ? [link.location.textSpans, ...(link.location.alternatives ?? [])]
      : link.grounding?.support === 'literal'
        ? [link.grounding.textSpans, ...(link.grounding.alternatives ?? [])]
        : []

    if (occGroups.length > 0) {
      for (const [groupIndex, spans] of occGroups.entries()) {
        if (!spans.length) continue
        const first = spans[0]!
        const segAnchorId = `a_${first.segment}`
        let candidateId = link.evidenceAnchorId === segAnchorId
          ? link.evidenceAnchorId
          : anchorsById.has(segAnchorId)
            ? segAnchorId
            : groupIndex === 0
              ? link.evidenceAnchorId
              : segAnchorId
        if (groupIndex === 0 && link.evidenceAnchorId.startsWith(`${segAnchorId}_`)) {
          candidateId = link.evidenceAnchorId
        } else if (groupIndex > 0 && (link.evidenceAnchorId.startsWith(`${segAnchorId}_`) || !anchorsById.has(segAnchorId))) {
          candidateId = resolveTableCellAnchor(document, link, first.segment, first.start, first.end) ?? link.evidenceAnchorId
        }
        const anchor = anchorsById.get(candidateId)
        if (!anchor) continue
        const occLink = expanded.find(each => each.evidenceAnchorId === anchor.anchor_id) ?? link
        const linkWithTarget: SourceEvidenceLink = { ...occLink, targetSpans: spans }
        const pos = positionOf(anchor)
        const observations = anchor.producer_observations
        if (Array.isArray(observations) && observations.length > 0) {
          const validObs = observations.filter(obs =>
            (!link.occurrenceIds || link.occurrenceIds.includes(obs.occurrence_id))
            && verifiedEvidenceBbox(document, obs) !== null)
          if (!validObs.length) continue
          const targetPage = segmentPage(first.segment)
          const obs = (targetPage !== null ? validObs.find(each => each.page_number === targetPage) : undefined) ?? validObs[0]!
          push({
            anchorId: anchor.anchor_id,
            occurrenceId: obs.occurrence_id,
            pageNumber: obs.page_number,
            spans,
            link: linkWithTarget,
            ...pos,
            start: first.start,
            y0: obs.bbox.y0,
            x0: obs.bbox.x0,
          })
        } else {
          push({
            anchorId: anchor.anchor_id,
            pageNumber: segmentPage(first.segment),
            spans,
            link: linkWithTarget,
            ...pos,
            start: first.start,
            y0: 0,
            x0: 0,
          })
        }
      }
      continue
    }

    const anchor = anchorsById.get(link.evidenceAnchorId)
    if (!anchor) continue
    const pos = positionOf(anchor)
    const observations = anchor.producer_observations
    if (Array.isArray(observations) && observations.length > 0) {
      const validObs = observations.filter(obs =>
        (!link.occurrenceIds || link.occurrenceIds.includes(obs.occurrence_id))
        && verifiedEvidenceBbox(document, obs) !== null)
      for (const obs of validObs) {
        push({
          anchorId: anchor.anchor_id,
          occurrenceId: obs.occurrence_id,
          pageNumber: obs.page_number,
          link,
          ...pos,
          start: 0,
          y0: obs.bbox.y0,
          x0: obs.bbox.x0,
        })
      }
    } else {
      push({
        anchorId: anchor.anchor_id,
        pageNumber: null,
        link,
        ...pos,
        start: 0,
        y0: 0,
        x0: 0,
      })
    }
  }

  raw.sort((a, b) =>
    (a.pageNumber ?? Number.POSITIVE_INFINITY) - (b.pageNumber ?? Number.POSITIVE_INFINITY)
    || a.blockIdx - b.blockIdx
    || a.row - b.row
    || a.col - b.col
    || a.start - b.start
    || a.y0 - b.y0
    || a.x0 - b.x0)

  const total = raw.length
  return raw.map((item, index) => ({
    index,
    total,
    anchorId: item.anchorId,
    ...(item.occurrenceId !== undefined ? { occurrenceId: item.occurrenceId } : {}),
    pageNumber: item.pageNumber,
    ...(item.spans !== undefined ? { spans: item.spans } : {}),
    link: item.link,
  }))
}

export function matchValueOccurrence(
  occurrences: readonly ValueOccurrence[],
  target: { occurrenceId?: string; anchorId?: string; textSpans?: string },
): number {
  if (!occurrences.length) return 0
  if (target.textSpans) {
    try {
      const spanKeys = new Set(JSON.parse(target.textSpans) as string[])
      const bySpan = occurrences.findIndex(occ =>
        occ.spans?.some(span => spanKeys.has(`${span.segment}:${span.start}:${span.end}`)))
      if (bySpan >= 0) return bySpan
    } catch { /* ignore malformed dataset */ }
  }
  if (target.occurrenceId) {
    const byOccurrence = occurrences.findIndex(occ => occ.occurrenceId === target.occurrenceId)
    if (byOccurrence >= 0) return byOccurrence
  }
  if (target.anchorId) {
    const byAnchor = occurrences.findIndex(occ => occ.anchorId === target.anchorId)
    if (byAnchor >= 0) return byAnchor
  }
  return 0
}

export function verifiedEvidenceBbox(
  document: ParsedDocument,
  occurrence: EvidenceOccurrence,
): { x0: number; y0: number; x1: number; y1: number } | null {
  const page = document.pages.find(
    (candidate) => candidate.page_number === occurrence.page_number,
  )
  if (!page) return null
  const raw = occurrence.bbox
  if (typeof raw.x0 !== 'number' || typeof raw.y0 !== 'number' || typeof raw.x1 !== 'number' || typeof raw.y1 !== 'number') return null
  if (![raw.x0, raw.y0, raw.x1, raw.y1].every(Number.isFinite) || raw.x1 <= raw.x0 || raw.y1 <= raw.y0) return null
  if (raw.x0 < 0 || raw.y0 < 0 || raw.x1 > page.width_pt || raw.y1 > page.height_pt) return null
  return { x0: raw.x0, y0: raw.y0, x1: raw.x1, y1: raw.y1 }
}
