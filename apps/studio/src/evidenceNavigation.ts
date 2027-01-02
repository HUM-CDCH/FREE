import {
  segmentPage,
  type ParsedEvidenceAnchor,
  type ParsedDocument,
  type ProducerObservation,
  type TextProducerObservation,
} from 'extraction/parsed-document'
import type { EvidenceLink, ValueBox } from 'extraction/durable-types'
import { boxEvidenceAnchor } from './boxEvidence'

export type TextSpan = NonNullable<EvidenceLink['location']>['textSpans'][number]
export type EvidenceOccurrence = TextProducerObservation | ProducerObservation
export type PlacedBoxGroup = Readonly<{
  occurrence?: number
  spans?: readonly TextSpan[]
  boxes: readonly ValueBox[]
}>
export type SourceEvidenceLink = EvidenceLink & {
  contextOnly?: true
  targetSpans?: readonly TextSpan[]
  placedBoxes?: readonly PlacedBoxGroup[]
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

/** Review and Compare must focus the same selected occurrences, including on a pinned source. */
export function selectedEvidenceAnchor(
  document: ParsedDocument | null | undefined, anchorId: string, occurrenceIds?: readonly string[], link?: EvidenceLink,
): ParsedEvidenceAnchor | null {
  if (!document) return null
  const anchor = document.evidence_index.anchors.find(each => each.anchor_id === anchorId)
    ?? (link?.evidenceAnchorId === anchorId ? boxEvidenceAnchor(document, link) : null)
  if (!anchor || !occurrenceIds) return anchor
  const selected = (obs: EvidenceOccurrence) => occurrenceIds.includes(obs.occurrence_id)
  if (!anchor.producer_observations.some(selected)) return null
  return anchor.kind === 'text'
    ? { ...anchor, producer_observations: anchor.producer_observations.filter(selected) }
    : { ...anchor, producer_observations: anchor.producer_observations.filter(selected) }
}

export function sameCanonicalSpans(
  a: readonly TextSpan[] | undefined,
  b: readonly TextSpan[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((span, index) => span.segment === b[index]!.segment && span.start === b[index]!.start && span.end === b[index]!.end)
}

function occurrenceGroupsOf(link: EvidenceLink): readonly (readonly TextSpan[])[] {
  if (link.location) return [link.location.textSpans, ...(link.location.alternatives ?? [])]
  if (link.grounding && (!('support' in link.grounding) || link.grounding.support === 'literal')) {
    return [link.grounding.textSpans, ...(link.grounding.alternatives ?? [])]
  }
  return []
}

function anchorIdForOccurrencePart(
  link: EvidenceLink,
  segment: string,
  cell: string | undefined,
  isPrimaryOccurrence: boolean,
): string {
  if (cell) return `a_${segment}_${cell}`
  const segId = `a_${segment}`
  if (isPrimaryOccurrence && (link.evidenceAnchorId === segId || link.evidenceAnchorId.startsWith(`${segId}_`))) {
    return link.evidenceAnchorId
  }
  return segId
}

/** A continued or repeated value keeps its primary precision and locates its other source anchors directly from
 *  canonical spans and `alternativeBoxes` (including sibling table cells), preserving per-occurrence box groups. */
export function sourceEvidenceLinks(
  link: EvidenceLink,
  anchors: Pick<ReadonlySet<string>, 'has'>,
): SourceEvidenceLink[] {
  const links: SourceEvidenceLink[] = [link]
  if ((link as SourceEvidenceLink).contextOnly) return links
  if (link.precision === 'input' && !link.contextSpans?.length) return links
  if (link.precision !== 'input') {
    const occGroups = occurrenceGroupsOf(link)
    const altBoxes = link.alternativeBoxes ?? []
    const boxesByAnchor = new Map<string, PlacedBoxGroup[]>()
    const addPlacedGroup = (anchorId: string, group: PlacedBoxGroup) => {
      if (!group.boxes.length) return
      const existing = boxesByAnchor.get(anchorId) ?? []
      existing.push(group)
      boxesByAnchor.set(anchorId, existing)
    }

    if (altBoxes.length > 0) {
      if (link.valueBoxes?.length) {
        addPlacedGroup(link.evidenceAnchorId, { occurrence: 0, spans: occGroups[0], boxes: link.valueBoxes })
      }
      for (const group of altBoxes) {
        const occSpans = group.spans ?? (group.occurrence !== undefined ? occGroups[group.occurrence] : undefined)
        const targetId = anchorIdForOccurrencePart(link, group.segment, group.cell, group.occurrence === 0)
        addPlacedGroup(targetId, { occurrence: group.occurrence, spans: occSpans, boxes: group.boxes })
      }
      const primaryGroups = boxesByAnchor.get(link.evidenceAnchorId) ?? []
      const primaryBoxes = primaryGroups.flatMap(group => group.boxes)
      links[0] = {
        ...link,
        valueBoxes: primaryBoxes.length ? primaryBoxes : undefined,
        alternativeBoxes: undefined,
        ...(primaryGroups.length ? { placedBoxes: primaryGroups } : {}),
      }
    }

    const firstSpansByAnchor = new Map<string, readonly TextSpan[]>()
    for (const [occIndex, group] of occGroups.entries()) {
      const matchingAlt = altBoxes.find(alt => alt.occurrence === occIndex || sameCanonicalSpans(alt.spans, group))
      for (const span of group) {
        const cell = span.cell ?? (matchingAlt?.segment === span.segment ? matchingAlt.cell : undefined)
        const targetId = anchorIdForOccurrencePart(link, span.segment, cell, occIndex === 0)
        if (!firstSpansByAnchor.has(targetId)) firstSpansByAnchor.set(targetId, group)
      }
    }
    for (const group of altBoxes) {
      const targetId = anchorIdForOccurrencePart(link, group.segment, group.cell, group.occurrence === 0)
      if (!firstSpansByAnchor.has(targetId)) {
        const spans = group.spans ?? (group.occurrence !== undefined ? occGroups[group.occurrence] : undefined)
        if (spans) firstSpansByAnchor.set(targetId, spans)
      }
    }

    const secondaryIds = new Set<string>([
      ...firstSpansByAnchor.keys(),
      ...boxesByAnchor.keys(),
    ])
    for (const targetId of secondaryIds) {
      if (targetId === link.evidenceAnchorId || !anchors.has(targetId)) continue
      const groups = boxesByAnchor.get(targetId) ?? []
      const boxes = groups.flatMap(group => group.boxes)
      const isCell = /^a_p\d+_s\d+_r\d+_c\d+$/.test(targetId)
      const targetSpans = firstSpansByAnchor.get(targetId)
      links.push({
        ...link,
        evidenceAnchorId: targetId,
        precision: isCell ? 'cell' : 'segment',
        valueBoxes: boxes.length ? boxes : undefined,
        alternativeBoxes: undefined,
        ...(groups.length ? { placedBoxes: groups } : {}),
        ...(targetSpans ? { targetSpans } : {}),
      })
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
      placedBoxes: undefined,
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
    const expanded = sourceEvidenceLinks(link, anchorsById)
    const occGroups = occurrenceGroupsOf(link)

    if (occGroups.length > 0) {
      for (const [groupIndex, spans] of occGroups.entries()) {
        if (!spans.length) continue
        const first = spans[0]!
        const matchingAlt = link.alternativeBoxes?.find(alt =>
          (alt.occurrence === groupIndex || sameCanonicalSpans(alt.spans, spans)) && alt.segment === first.segment)
        const cell = first.cell ?? matchingAlt?.cell
        let candidateId = anchorIdForOccurrencePart(link, first.segment, cell, groupIndex === 0)
        if (!anchorsById.has(candidateId) && groupIndex === 0) candidateId = link.evidenceAnchorId
        const anchor = anchorsById.get(candidateId) ?? (anchorsById.has(`a_${first.segment}`) ? anchorsById.get(`a_${first.segment}`) : undefined)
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

    const anchor = anchorsById.get(link.evidenceAnchorId) ?? boxEvidenceAnchor(document, link)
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
