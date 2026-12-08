import { normalizeWhiteSpaces } from 'normalize-text'
import { anchorText, type ParsedDocument } from 'extraction/parsed-document'
import type { EvidenceLink } from 'extraction/durable-types'
import type { RailRow } from './reviewVocabulary'
import { valueParts, type RetainedValue } from './durableRailModel'

const MAX_PROVISIONAL_MARKS = 64

export type ProvisionalMark = {
  key: string
  name: string
  value: string
  field: string
  link: EvidenceLink
}

function normalizeForPreview(text: string): string {
  const joined = text
    .replaceAll('\u00ad', '')
    .normalize('NFKC')
    .replace(/-[^\S\n]*\n\s*(?=\p{Ll})/gu, '')
  return normalizeWhiteSpaces(joined)
    .replace(/(?<=\S)\s+(?=[.,;:!?)\]])/g, '')
    .replace(/(?<=[([])\s+/g, '')
}

/** Display-only text matches while citations are checked. They never become saved Evidence or review decisions.
 * Matches normalize compatibility forms, line-break hyphenation, whitespace runs, and OCR punctuation spacing while
 * preserving case and token boundaries. A value shorter than 3 code points (before or after normalization), missing,
 * partial-token, or paraphrased has no preview; above that threshold, every matching anchor (up to 64) is marked
 * with its original unnormalized value. */
export function provisionalMarks(document: ParsedDocument) {
  const texts = document.evidence_index.anchors.flatMap(anchor => {
    const raw = anchorText(document, anchor)
    const text = raw ? normalizeForPreview(raw) : ''
    return text ? [{anchorId: anchor.anchor_id, text}] : []
  })
  const matches = new Map<string, readonly string[]>()
  const findAnchors = (text: string): readonly string[] => {
    const cached = matches.get(text)
    if (cached) return cached
    const found: string[] = []
    const word = (character: string) => /[\p{L}\p{N}\p{M}_]/u.test(character)
    const points = Array.from(text)
    const firstWord = word(points[0]!)
    const lastWord = word(points.at(-1)!)
    for (const source of texts) {
      for (let at = source.text.indexOf(text); at !== -1; at = source.text.indexOf(text, at + 1)) {
        const before = [...source.text.slice(Math.max(0, at - 2), at)].at(-1) ?? '', after = [...source.text.slice(at + text.length, at + text.length + 2)][0] ?? ''
        if ((firstWord && word(before)) || (lastWord && word(after))) continue
        found.push(source.anchorId)
        break
      }
      if (found.length >= MAX_PROVISIONAL_MARKS) break
    }
    matches.set(text, found)
    return found
  }
  function mark(key: string, name: string, value: unknown, field: string, path: (string | number)[]): ProvisionalMark[] {
    if (typeof value !== 'string') return []
    const trimmed = value.trim()
    if (Array.from(trimmed).length < 3) return []
    const normalized = normalizeForPreview(trimmed)
    if (Array.from(normalized).length < 3) return []
    return findAnchors(normalized).map(anchorId => ({
      key, name, value, field, link: {resultPath: path, evidenceAnchorId: anchorId} satisfies EvidenceLink,
    }))
  }
  return (values: readonly RetainedValue[], reading: readonly RailRow[] = []) => {
    const previews = values.flatMap(value => {
      if (value.grounding !== 'provisional' || value.processing !== 'saved' || value.correction || value.disagreement) return []
      const parts = value.node.type === 'object' || value.node.type === 'array' ? valueParts(value)
        : [{key:value.id, path:value.path, name:value.node.name, value:value.modelValue, link:value.links[0] ?? null}]
      return parts.flatMap(part => part.link ? [] : mark(part.key, part.name, part.value, value.node.name, [...part.path]))
    })
    for (const row of reading) {
      // A writing chip means the stream still has this field open. Its text can still grow.
      if (row.kind === 'reading' && !row.chip) previews.push(...mark(row.key, row.name, row.value, row.name, row.resultPath))
    }
    return previews
  }
}
