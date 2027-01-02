/**
 * The Parsing Service's Evidence links, as durable saved values carry them (`durableValueSchema` `evidence.producer`),
 * and their projection onto the review rail's `EvidenceLink`.
 */
import { z } from 'zod'

const path = z.array(z.union([z.string(), z.number().int().nonnegative()]))
const span = z.object({
  segment: z.string().regex(/^p\d+_s\d+$/),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  cell: z.string().regex(/^r\d+_c\d+$/).optional(),
})
const finite = z.number().finite()
/** A box in PDF points from the top-left of the displayed page, as `bbox_pt` is. */
const valueBox = z.tuple([finite, finite, finite, finite]).refine(([x0, y0, x1, y1]) => x0 < x1 && y0 < y1, { message: 'a value box must have positive area' })
const alternativeBoxGroup = z.object({
  segment: z.string().regex(/^p\d+_s\d+$/),
  cell: z.string().regex(/^r\d+_c\d+$/).optional(),
  occurrence: z.number().int().nonnegative().optional(),
  spans: z.array(span.strict()).min(1).optional(),
  boxes_pt: z.array(valueBox).min(1).max(64),
}).strict()
const withinBoxBudget = (link: { value_boxes_pt?: unknown[]; alternative_boxes_pt?: { boxes_pt: unknown[] }[] }) =>
  (link.value_boxes_pt?.length ?? 0) + (link.alternative_boxes_pt?.reduce((sum, group) => sum + group.boxes_pt.length, 0) ?? 0) <= 64
const isOrderedNonOverlappingSpans = (spans: readonly z.infer<typeof span>[]) => {
  let previousPage = 0, previousIndex = -1, previousEnd = 0
  for (const { segment, start, end } of spans) {
    const [page, index] = segment.slice(1).split('_s').map(Number) as [number, number]
    if (start >= end || page < previousPage || (page === previousPage &&
        (index < previousIndex || (index === previousIndex && start < previousEnd)))) return false
    previousPage = page
    previousIndex = index
    previousEnd = end
  }
  return true
}
/** kei-exp's `Link`, with `path` and `bbox_pt` as lists; versions 2 and 3 extend it. `value_boxes_pt` (ADR 0031): where the
 *  value prints on the link's page, one box per printed line, or per printed word where it was placed from a scan's page
 *  image; absent when nothing was placed. */
const linkSchema = z.object({
  path,
  segment: z.string().regex(/^p\d+_s\d+$/),
  page: z.number().int().positive(),
  bbox_pt: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  verbatim: z.boolean(),
  linked_by: z.enum(['lexical', 'model']),
  cell: z
    .string()
    .regex(/^r\d+_c\d+$/)
    .nullable()
    .optional(),
  precision: z.enum(['cell', 'segment', 'input']).optional(),
  value_boxes_pt: z.array(valueBox).min(1).max(64).optional(),
  alternative_boxes_pt: z.array(alternativeBoxGroup).min(1).max(64).optional(),
  context: z.array(span.strict().refine(each => each.start < each.end)).min(1).optional(),
})
/** Article locations cover the primary printing (and any repeated printings in `alternatives`), in canonical reading order. */
export const evidenceSchema = linkSchema.extend({
  // An interim Article root must be attributed again on adoption (retained._adopted_evidence).
  partialRecord: z.literal(true).optional(),
  location: z.object({
    spans: z.array(span.strict()).min(1),
    alternatives: z.array(z.array(span.strict()).min(1)).min(1).optional(),
    raw: z.string().min(1),
  }).strict().optional(),
}).refine(link => {
  const spans = link.location?.spans
  if (!spans) return true
  if (spans.length > 1 && (!link.verbatim || link.cell || link.precision === 'input')) return false
  if (!isOrderedNonOverlappingSpans(spans)) return false
  if (!spans.some(each => each.segment === link.segment)) return false
  return !link.location?.alternatives || link.location.alternatives.every(isOrderedNonOverlappingSpans)
}, { path: ['location'], message: 'location must contain ordered, non-overlapping ranges including the link’s segment' })
  .refine(withinBoxBudget, { path: ['alternative_boxes_pt'], message: 'combined value boxes may not exceed 64' })
/** Version 3 evidence (`kie/extract/unified.py` `_link`): a located value, its literal span or the passage that
 *  supports a yes/no, a label or a derived value, and the occurrence of the list item it belongs to. `verification`:
 *  an independent reading accepted the inherited value; `lexical`: code alone located it in its record's text. A
 *  kept record-field proposal whose located quote does not print its value (`value_not_in_quote`) links that quote
 *  the same way, `lexical` and `supporting`: code located the quote, and accepted nothing. */
export const unifiedEvidenceSchema = linkSchema.extend({
  linked_by: z.enum(['verification', 'lexical']),
  support: z.enum(['literal', 'supporting']),
  spans: z.array(span).min(1),
  alternatives: z.array(z.array(span)),
  precision: z.enum(['cell', 'segment', 'input']),
  raw: z.string(),
  item: z.array(span).nullable(),
}).refine(withinBoxBudget, { path: ['alternative_boxes_pt'], message: 'combined value boxes may not exceed 64' })

/** Direct box evidence emitted by the vision-first line-anchored engine (`kei_exp.kie.vision`).
 *  Grounded strictly when `boxes_pt` holds verified printed word/line boxes; absent `boxes_pt` is page-only. */
export const boxEvidenceSchema = z.object({
  kind: z.literal('box'),
  path,
  page: z.number().int().positive(),
  boxes_pt: z.array(valueBox).min(1).max(64).optional(),
  text: z.string(),
  source: z.enum(['pdf', 'ocr']),
  support: z.enum(['literal', 'supporting']),
}).strict().superRefine((link, context) => {
  if (!link.boxes_pt?.length) {
    if (link.text !== '') {
      context.addIssue({ code: 'custom', path: ['text'], message: 'Page-only box Evidence must carry empty text.' })
    }
    if (link.support !== 'supporting') {
      context.addIssue({ code: 'custom', path: ['support'], message: 'Page-only box Evidence must be supporting.' })
    }
  }
})

/** The Evidence anchor a kei link names: the segment's text anchor (or cell anchor), or for direct box links
 *  `b_p{page}` followed by each box's four coordinates in 1/100 pt, or `p{page}` when page-only. */
export const evidenceAnchorIdOf = (
  link:
    | { kind: 'box'; page: number; boxes_pt?: readonly [number, number, number, number][] }
    | { kind?: undefined; segment: string; cell?: string | null },
): string => {
  if (link.kind === 'box') {
    if (!link.boxes_pt?.length) return `p${link.page}`
    return `b_p${link.page}_${link.boxes_pt.flat().map(point => Math.round(point * 100)).join('_')}`
  }
  return `a_${link.segment}${link.cell ? `_${link.cell}` : ''}`
}

const valueBoxes = (link: { value_boxes_pt?: [number, number, number, number][] }) =>
  link.value_boxes_pt ? { valueBoxes: link.value_boxes_pt.map(([x0, y0, x1, y1]) => ({ x0, y0, x1, y1 })) } : {}
const alternativeBoxes = (link: { alternative_boxes_pt?: z.infer<typeof alternativeBoxGroup>[] }) =>
  link.alternative_boxes_pt
    ? {
        alternativeBoxes: link.alternative_boxes_pt.map(group => ({
          segment: group.segment,
          ...(group.cell !== undefined ? { cell: group.cell } : {}),
          ...(group.occurrence !== undefined ? { occurrence: group.occurrence } : {}),
          ...(group.spans !== undefined ? { spans: group.spans } : {}),
          boxes: group.boxes_pt.map(([x0, y0, x1, y1]) => ({ x0, y0, x1, y1 })),
        })),
      }
    : {}
const contextSpans = (link: { context?: z.infer<typeof span>[] }) =>
  link.context ? { contextSpans: link.context } : {}

/** A version 3 link as the Extraction keeps it: its spans and how they were linked (`VerifiedGrounding`). */
export function unifiedEvidenceLink(link: z.infer<typeof unifiedEvidenceSchema>, evidenceAnchorId: string) {
  return {
    resultPath: link.path, evidenceAnchorId, precision: link.precision, verbatim: link.verbatim,
    grounding: {
      linkedBy: link.linked_by, support: link.support, textSpans: link.spans, alternatives: link.alternatives,
      precision: link.precision, raw: link.raw, itemSpans: link.item,
    },
    ...valueBoxes(link),
    ...alternativeBoxes(link),
    ...contextSpans(link),
  }
}

/** A direct vision-first box link as the Extraction keeps it (`precision: 'segment'` so anchor dimming applies). */
export function boxEvidenceLink(link: z.infer<typeof boxEvidenceSchema>, evidenceAnchorId: string) {
  return {
    resultPath: link.path,
    evidenceAnchorId,
    page: link.page,
    precision: 'segment' as const,
    verbatim: link.support === 'literal',
    ...(link.boxes_pt ? { valueBoxes: link.boxes_pt.map(([x0, y0, x1, y1]) => ({ x0, y0, x1, y1 })) } : {}),
  }
}

/** A version 1 link as the Extraction keeps it. */
export function plainEvidenceLink(link: z.infer<typeof evidenceSchema>, evidenceAnchorId: string) {
  return {
    resultPath: link.path, evidenceAnchorId,
    ...(link.precision ? { precision: link.precision } : {}),
    verbatim: link.verbatim,
    ...(link.linked_by === 'lexical' ? { linkedBy: 'lexical' as const } : {}),
    // A display location only: never `grounding`, which names a version 2 or 3 rule and its review wording.
    ...(link.location ? {
      location: {
        textSpans: link.location.spans,
        ...(link.location.alternatives ? { alternatives: link.location.alternatives } : {}),
        raw: link.location.raw,
      },
    } : {}),
    ...valueBoxes(link),
    ...alternativeBoxes(link),
    ...contextSpans(link),
  }
}
