import type { ValueBox } from 'extraction/durable-types'
import type { ParsedDocument, ParsedEvidenceAnchor, TextEvidenceAnchor } from 'extraction/parsed-document'
import { boxAnchorPage } from '../shared/compareValueHelpers'
export { boxAnchorPage }

/** Minimal shape of a direct box Evidence link (`evidenceAnchorId`: `b_p{page}_...`). */
export type BoxAnchorSource = {
  readonly evidenceAnchorId: string
  readonly valueBoxes?: readonly ValueBox[]
}

/** Build one synthetic `TextEvidenceAnchor` for a direct box link if every box sits inside the page bounds.
 *  Never added to `content_stream` or Markdown rendering; used solely for PDF overlay/navigation lookups. */
export function boxEvidenceAnchor(document: ParsedDocument, source: BoxAnchorSource): TextEvidenceAnchor | null {
  const pageNumber = boxAnchorPage(source.evidenceAnchorId)
  if (pageNumber === null || !source.valueBoxes?.length) return null
  const page = document.pages.find(each => each.page_number === pageNumber)
  if (!page) return null
  const allValid = source.valueBoxes.every(box =>
    [box.x0, box.y0, box.x1, box.y1].every(Number.isFinite)
    && box.x1 > box.x0
    && box.y1 > box.y0
    && box.x0 >= 0
    && box.y0 >= 0
    && box.x1 <= page.width_pt
    && box.y1 <= page.height_pt,
  )
  if (!allValid) return null
  return {
    kind: 'text',
    anchor_id: source.evidenceAnchorId,
    content_sha256: document.document.content_sha256,
    preprocess_id: document.preprocessing.preprocess_id,
    block_id: source.evidenceAnchorId,
    markdown_span: { start: 0, end: 0 },
    producer_observations: source.valueBoxes.map((bbox, idx) => ({
      occurrence_id: `${source.evidenceAnchorId}_${idx}`,
      page_number: pageNumber,
      producer_ref: null,
      bbox: { x0: bbox.x0, y0: bbox.y0, x1: bbox.x1, y1: bbox.y1 },
    })),
  }
}

/** Return a shallow copy of `document` augmented with synthetic anchors for direct box links.
 *  Returns `document` unchanged when no valid new box anchors are present. */
export function withBoxEvidence(document: ParsedDocument, sources: readonly BoxAnchorSource[]): ParsedDocument {
  if (!sources.length) return document
  const existing = new Set(document.evidence_index.anchors.map(anchor => anchor.anchor_id))
  const added: ParsedEvidenceAnchor[] = []
  for (const source of sources) {
    if (existing.has(source.evidenceAnchorId)) continue
    const anchor = boxEvidenceAnchor(document, source)
    if (!anchor) continue
    existing.add(anchor.anchor_id)
    added.push(anchor)
  }
  if (!added.length) return document
  return {
    ...document,
    evidence_index: {
      anchors: [...document.evidence_index.anchors, ...added],
    },
  }
}
