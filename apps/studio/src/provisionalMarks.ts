import { previewMatcher } from './previewMatcher'
import { anchorText, type ParsedDocument } from 'extraction/parsed-document'
import type { EvidenceLink } from 'extraction/durable-types'
import { valueParts, type RetainedValue } from './durableRailModel'

export function anchorTexts(document:ParsedDocument) {
  return document.evidence_index.anchors.flatMap(anchor => {
    const text = anchorText(document, anchor)
    return text ? [{anchorId: anchor.anchor_id, text}] : []
  })
}

/** Display-only text matches while citations are checked. They never become saved Evidence or review decisions.
 * A repeated, missing or partial-token match has no preview; only the verifier can decide what supports a field. */
export function provisionalMarks(document: ParsedDocument, values: readonly RetainedValue[]) {
  const unique=previewMatcher(anchorTexts(document))
  return values.flatMap(value => {
    if (value.grounding !== 'provisional' || value.processing !== 'saved' || value.correction || value.disagreement) return []
    const parts = value.node.type === 'object' || value.node.type === 'array' ? valueParts(value)
      : [{key:value.id, path:value.path, name:value.node.name, value:value.modelValue, link:value.links[0] ?? null}]
    return parts.flatMap(part => {
      if (part.link || typeof part.value !== 'string' || !part.value.trim()) return []
      const anchorId = unique(part.value)
      return anchorId ? [{key:part.key, name:part.name, value:part.value, field:value.node.name,
        link:{resultPath:[...part.path], evidenceAnchorId:anchorId} satisfies EvidenceLink}] : []
    })
  })
}
