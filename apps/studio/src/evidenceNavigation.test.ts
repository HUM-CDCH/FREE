// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import type { ParsedDocument } from 'extraction/parsed-document'
import type { EvidenceLink } from 'extraction/durable-types'
import { anchorOccurrences, matchValueOccurrence, sourceEvidenceLinks, valueOccurrences, verifiedEvidenceBbox } from './evidenceNavigation'

describe('source-document Evidence navigation', () => {
  it('expands an Article location across pages while keeping its primary anchor and boxes', () => {
    const link = { resultPath: ['records', 0, 'content'], evidenceAnchorId: 'a_p1_s3', precision: 'segment' as const,
      location: { textSpans: [{ segment: 'p1_s3', start: 0, end: 6 }, { segment: 'p2_s0', start: 0, end: 4 }],
        raw: 'Before\nnext' }, valueBoxes: [{ x0: 1, y0: 2, x1: 3, y1: 4 }] }
    const result = sourceEvidenceLinks(link, new Set(['a_p1_s3', 'a_p2_s0']))
    expect(result).toHaveLength(2)
    expect(result[0]).toBe(link)
    expect(result[1]).toMatchObject({ evidenceAnchorId: 'a_p2_s0', location: link.location, valueBoxes: undefined })
  })

  it('expands location.alternatives and grounding.alternatives and attaches matching alternativeBoxes', () => {
    const primaryBox = { x0: 1, y0: 2, x1: 3, y1: 4 }
    const altBoxP2 = { x0: 10, y0: 20, x1: 30, y1: 40 }
    const altBoxP3 = { x0: 5, y0: 15, x1: 25, y1: 35 }
    const articleLink: EvidenceLink = {
      resultPath: ['records', 0, 'city'],
      evidenceAnchorId: 'a_p1_s0',
      precision: 'segment',
      location: {
        textSpans: [{ segment: 'p1_s0', start: 0, end: 5 }],
        alternatives: [[{ segment: 'p2_s0', start: 0, end: 5 }], [{ segment: 'p2_s0', start: 10, end: 15 }]],
        raw: 'Paris',
      },
      valueBoxes: [primaryBox],
      alternativeBoxes: [{ segment: 'p2_s0', boxes: [altBoxP2] }],
    }
    const expandedArticle = sourceEvidenceLinks(articleLink, new Set(['a_p1_s0', 'a_p2_s0']))
    expect(expandedArticle).toHaveLength(2)
    expect(expandedArticle[0]!.valueBoxes).toEqual([primaryBox])
    expect(expandedArticle[1]).toMatchObject({
      evidenceAnchorId: 'a_p2_s0',
      precision: 'segment',
      valueBoxes: [altBoxP2],
    })

    const catalogLink: EvidenceLink = {
      resultPath: ['records', 0, 'city'],
      evidenceAnchorId: 'a_p1_s0',
      precision: 'segment',
      grounding: {
        linkedBy: 'verification',
        support: 'literal',
        textSpans: [{ segment: 'p1_s0', start: 0, end: 5 }],
        alternatives: [[{ segment: 'p3_s1', start: 2, end: 7 }]],
        precision: 'segment',
        raw: 'Paris',
        itemSpans: null,
      },
      valueBoxes: [primaryBox],
      alternativeBoxes: [{ segment: 'p3_s1', boxes: [altBoxP3] }],
    }
    const expandedCatalog = sourceEvidenceLinks(catalogLink, new Set(['a_p1_s0', 'a_p3_s1']))
    expect(expandedCatalog).toHaveLength(2)
    expect(expandedCatalog[1]).toMatchObject({
      evidenceAnchorId: 'a_p3_s1',
      precision: 'segment',
      valueBoxes: [altBoxP3],
    })
  })

  it('orders repeated occurrences in document order, keeps continued spans as 1 occurrence, and matches mark clicks', () => {
    const doc = {
      content_stream: [
        { kind: 'paragraph', block_id: 'b_p1_s0', page_number: 1, text: 'Paris and Paris' },
        { kind: 'paragraph', block_id: 'b_p2_s0', page_number: 2, text: 'Paris again' },
      ],
      pages: [
        { page_number: 1, width_pt: 100, height_pt: 100, rotation: 0 },
        { page_number: 2, width_pt: 100, height_pt: 100, rotation: 0 },
      ],
      tables: [],
      evidence_index: {
        anchors: [
          { kind: 'text', anchor_id: 'a_p1_s0', block_id: 'b_p1_s0', markdown_span: { start: 0, end: 15 },
            producer_observations: [{ occurrence_id: 'occ-1', page_number: 1, producer_ref: null, bbox: { x0: 1, y0: 1, x1: 50, y1: 10 } }] },
          { kind: 'text', anchor_id: 'a_p2_s0', block_id: 'b_p2_s0', markdown_span: { start: 17, end: 28 },
            producer_observations: [{ occurrence_id: 'occ-2', page_number: 2, producer_ref: null, bbox: { x0: 1, y0: 1, x1: 50, y1: 10 } }] },
        ],
      },
    } as unknown as ParsedDocument

    const continued: EvidenceLink = {
      resultPath: ['content'],
      evidenceAnchorId: 'a_p1_s0',
      precision: 'segment',
      location: { textSpans: [{ segment: 'p1_s0', start: 0, end: 5 }, { segment: 'p2_s0', start: 0, end: 5 }], raw: 'Paris' },
    }
    expect(valueOccurrences(doc, [continued])).toHaveLength(1)

    const repeated: EvidenceLink = {
      resultPath: ['city'],
      evidenceAnchorId: 'a_p1_s0',
      precision: 'segment',
      location: {
        textSpans: [{ segment: 'p2_s0', start: 0, end: 5 }],
        alternatives: [[{ segment: 'p1_s0', start: 10, end: 15 }], [{ segment: 'p1_s0', start: 0, end: 5 }]],
        raw: 'Paris',
      },
    }
    const occurrences = valueOccurrences(doc, [repeated])
    expect(occurrences.map(o => [o.index, o.total, o.anchorId, o.spans![0]!.start])).toEqual([
      [0, 3, 'a_p1_s0', 0],
      [1, 3, 'a_p1_s0', 10],
      [2, 3, 'a_p2_s0', 0],
    ])
    expect(matchValueOccurrence(occurrences, { textSpans: JSON.stringify(['p1_s0:10:15']) })).toBe(1)
    expect(matchValueOccurrence(occurrences, { occurrenceId: 'occ-2' })).toBe(2)
    expect(valueOccurrences(doc, [{ resultPath: ['city'], evidenceAnchorId: 'a_p1_s0', precision: 'input' }])).toEqual([])
  })

  it('resolves same-segment table-cell alternatives and alternativeBoxes onto sibling cell anchors', () => {
    const primaryBox = { x0: 10, y0: 10, x1: 40, y1: 20 }
    const altBox = { x0: 10, y0: 40, x1: 40, y1: 50 }
    const doc = {
      content_stream: [
        { kind: 'table', block_id: 'b_p1_s1', table_id: 't_p1_s1', page_number: 1, parser: 'kei-exp' },
      ],
      pages: [{ page_number: 1, width_pt: 200, height_pt: 200, rotation: 0 }],
      tables: [{
        table_id: 't_p1_s1',
        rows: 2,
        cols: 2,
        cells: [
          { cell_id: 'r0_c0', row: 0, column: 0, text: 'Paris', evidence_anchor_id: 'a_p1_s1_r0_c0', bbox: { x0: 8, y0: 8, x1: 50, y1: 25 } },
          { cell_id: 'r0_c1', row: 0, column: 1, text: 'West', evidence_anchor_id: 'a_p1_s1_r0_c1', bbox: { x0: 60, y0: 8, x1: 110, y1: 25 } },
          { cell_id: 'r1_c0', row: 1, column: 0, text: 'Paris', evidence_anchor_id: 'a_p1_s1_r1_c0', bbox: { x0: 8, y0: 38, x1: 50, y1: 55 } },
          { cell_id: 'r1_c1', row: 1, column: 1, text: 'East', evidence_anchor_id: 'a_p1_s1_r1_c1', bbox: { x0: 60, y0: 38, x1: 110, y1: 55 } },
        ],
      }],
      evidence_index: {
        anchors: [
          { kind: 'table_cell', anchor_id: 'a_p1_s1_r0_c0', logical_table_id: 't_p1_s1', cell_id: 'r0_c0', canonical_row: 0, canonical_column: 0,
            producer_observations: [{ occurrence_id: 'occ-r0', page_number: 1, producer_ref: null, bbox: { x0: 8, y0: 8, x1: 50, y1: 25 } }] },
          { kind: 'table_cell', anchor_id: 'a_p1_s1_r1_c0', logical_table_id: 't_p1_s1', cell_id: 'r1_c0', canonical_row: 1, canonical_column: 0,
            producer_observations: [{ occurrence_id: 'occ-r1', page_number: 1, producer_ref: null, bbox: { x0: 8, y0: 38, x1: 50, y1: 55 } }] },
        ],
      },
    } as unknown as ParsedDocument
    const link: EvidenceLink = {
      resultPath: ['records', 0, 'city'],
      evidenceAnchorId: 'a_p1_s1_r0_c0',
      precision: 'cell',
      grounding: {
        linkedBy: 'verification',
        support: 'literal',
        precision: 'cell',
        raw: 'Paris',
        textSpans: [{ segment: 'p1_s1', start: 0, end: 5 }],
        alternatives: [[{ segment: 'p1_s1', start: 11, end: 16, cell: 'r1_c0' }]],
        itemSpans: null,
      },
      valueBoxes: [primaryBox],
      alternativeBoxes: [{ segment: 'p1_s1', cell: 'r1_c0', occurrence: 1, spans: [{ segment: 'p1_s1', start: 11, end: 16 }], boxes: [altBox] }],
    }

    const expanded = sourceEvidenceLinks(link, new Set(['a_p1_s1_r0_c0', 'a_p1_s1_r1_c0']))
    expect(expanded).toHaveLength(2)
    expect(expanded[0]!.evidenceAnchorId).toBe('a_p1_s1_r0_c0')
    expect(expanded[0]!.valueBoxes).toEqual([primaryBox])
    expect(expanded[1]).toMatchObject({
      evidenceAnchorId: 'a_p1_s1_r1_c0',
      precision: 'cell',
      valueBoxes: [altBox],
    })

    const occurrences = valueOccurrences(doc, [link])
    expect(occurrences.map(o => [o.index, o.total, o.anchorId, o.occurrenceId])).toEqual([
      [0, 2, 'a_p1_s1_r0_c0', 'occ-r0'],
      [1, 2, 'a_p1_s1_r1_c0', 'occ-r1'],
    ])
  })

  it('keeps Article same-cell repetitions on the cell anchor in offset order when no alternativeBoxes exist', () => {
    const doc = {
      content_stream: [
        { kind: 'table', block_id: 'b_p1_s1', table_id: 't_p1_s1', page_number: 1, parser: 'kei-exp' },
      ],
      pages: [{ page_number: 1, width_pt: 200, height_pt: 200, rotation: 0 }],
      tables: [{
        table_id: 't_p1_s1',
        rows: 1,
        cols: 1,
        cells: [
          { cell_id: 'r0_c0', row: 0, column: 0, text: 'Paris and Paris', evidence_anchor_id: 'a_p1_s1_r0_c0', bbox: { x0: 8, y0: 8, x1: 90, y1: 25 } },
        ],
      }],
      evidence_index: {
        anchors: [
          { kind: 'text', anchor_id: 'a_p1_s1', block_id: 'b_p1_s1', markdown_span: { start: 0, end: 15 },
            producer_observations: [{ occurrence_id: 'occ-table', page_number: 1, producer_ref: null, bbox: { x0: 8, y0: 8, x1: 90, y1: 25 } }] },
          { kind: 'table_cell', anchor_id: 'a_p1_s1_r0_c0', logical_table_id: 't_p1_s1', cell_id: 'r0_c0', canonical_row: 0, canonical_column: 0,
            producer_observations: [{ occurrence_id: 'occ-r0', page_number: 1, producer_ref: null, bbox: { x0: 8, y0: 8, x1: 90, y1: 25 } }] },
        ],
      },
    } as unknown as ParsedDocument
    const link: EvidenceLink = {
      resultPath: ['records', 0, 'city'],
      evidenceAnchorId: 'a_p1_s1_r0_c0',
      precision: 'cell',
      location: {
        textSpans: [{ segment: 'p1_s1', start: 0, end: 5 }],
        alternatives: [[{ segment: 'p1_s1', start: 10, end: 15, cell: 'r0_c0' }]],
        raw: 'Paris',
      },
    }

    const expanded = sourceEvidenceLinks(link, new Set(['a_p1_s1', 'a_p1_s1_r0_c0']))
    expect(expanded).toHaveLength(1)
    expect(expanded[0]!.evidenceAnchorId).toBe('a_p1_s1_r0_c0')

    const occurrences = valueOccurrences(doc, [link])
    expect(occurrences.map(o => [o.index, o.total, o.anchorId, o.spans![0]!.start])).toEqual([
      [0, 2, 'a_p1_s1_r0_c0', 0],
      [1, 2, 'a_p1_s1_r0_c0', 10],
    ])
  })

  it('opens attribution context without copying value highlights onto it', () => {
    const link = { resultPath: ['records', 0, 'country'], evidenceAnchorId: 'a_p1_s1', precision: 'segment' as const,
      contextSpans: [{ segment: 'p1_s0', start: 0, end: 12 }, { segment: 'p1_s0', start: 15, end: 20 }],
      valueBoxes: [{ x0: 1, y0: 2, x1: 3, y1: 4 }],
      location: { textSpans: [{ segment: 'p1_s1', start: 1, end: 4 }], raw: 'UK' } }
    const result = sourceEvidenceLinks(link, new Set(['a_p1_s0', 'a_p1_s1']))
    expect(result).toHaveLength(2)
    expect(result[0]).toBe(link)
    expect(result[1].evidenceAnchorId).toBe('a_p1_s0')
    expect(result[1].valueBoxes).toBeUndefined()
    expect(result[1].location).toBeUndefined()
    expect(result[1].contextOnly).toBe(true)
  })
  it('keeps attribution context that shares the value\'s own segment, once per segment', () => {
    const link = { resultPath: ['records', 0, 'name'], evidenceAnchorId: 'a_p1_s0', precision: 'segment' as const,
      contextSpans: [{ segment: 'p1_s0', start: 12, end: 21 }, { segment: 'p1_s0', start: 22, end: 30 }],
      location: { textSpans: [{ segment: 'p1_s0', start: 6, end: 11 }], raw: 'Smith' } }
    const result = sourceEvidenceLinks(link, new Set(['a_p1_s0']))
    expect(result).toHaveLength(2)
    expect(result[0]).toBe(link)
    expect(result[1]).toMatchObject({ evidenceAnchorId: 'a_p1_s0', contextOnly: true, location: undefined })
  })
  it('accepts rotated page-space geometry and rejects unsafe bounds', () => {
    const anchor = { kind: 'text' as const, anchor_id: 'a', content_sha256: 'a'.repeat(64), preprocess_id: 'p', block_id: 'b', markdown_span: { start: 0, end: 1 }, producer_observations: [{ occurrence_id: 'o', page_number: 1, producer_ref: '#/texts/1', bbox: { x0: 1, y0: 2, x1: 4, y1: 6 } }] }
    const occurrence = anchor.producer_observations[0]
    const parsed = { pages: [{ page_number: 1, width_pt: 10, height_pt: 10, rotation: 0 }] } as never
    expect(verifiedEvidenceBbox(parsed, occurrence)).toEqual({ x0: 1, y0: 2, x1: 4, y1: 6 })
    expect(verifiedEvidenceBbox(parsed, { ...occurrence, bbox: { x0: 1, y0: 2, x1: Number.NaN, y1: 6 } })).toBeNull()
    expect(verifiedEvidenceBbox(parsed, { ...occurrence, bbox: { x0: 1, y0: 2, x1: 11, y1: 6 } })).toBeNull()
    expect(verifiedEvidenceBbox({ pages: [{ page_number: 1, width_pt: 10, height_pt: 10, rotation: 90 }] } as never, occurrence)).toEqual(occurrence.bbox)
  })

  it('keeps every page-scoped occurrence for text spanning pages', () => {
    const anchor = { kind: 'text' as const, producer_observations: [
      { occurrence_id: 'page-1', page_number: 1 },
      { occurrence_id: 'page-2', page_number: 2 },
    ] } as never
    expect(anchorOccurrences(anchor).map((item) => item.page_number)).toEqual([1, 2])
  })
})
