import { describe, expect, it } from 'vitest'
import type { ParsedDocument } from 'extraction/parsed-document'
import { correctionEvidenceLink, evidenceLinkForBasis, modelEvidenceLink, valueEvidenceLink } from '../shared/compareValueHelpers'
import { durableRailRow, type RetainedValue } from './durableRailModel'
import { selectedEvidenceAnchor, valueOccurrences } from './evidenceNavigation'
import { boxAnchorPage, boxEvidenceAnchor, withBoxEvidence } from './boxEvidence'

function minimalDoc(): ParsedDocument {
  const sha = 'a'.repeat(64)
  return {
    schema_version: 'parsed_document.v2',
    document: {
      document_id: `doc_${sha}`,
      content_sha256: sha,
      source: { kind: 'upload', original_filename: 'doc.pdf', media_type: 'application/pdf', byte_size: 100 },
      created_at: '2026-12-30T00:00:00Z',
      page_count: 1,
      language_hints: [],
      is_encrypted: false,
      input_profile: { file_kind: 'pdf', detected_mime: 'application/pdf', pdf_version: '1.7', has_text_layer: true, has_images: false },
    },
    preprocessing: {
      preprocess_id: 'prep-1',
      profile: 'production_default',
      service_version: 'test',
      started_at: null,
      finished_at: null,
      status: 'completed',
      warnings: [],
    },
    page_count: 1,
    page_mapping_verified: true,
    artifacts: { source_ref: 'source.pdf', parsed_json_ref: 'parsed_document.json', markdown_ref: 'artifacts/document.llm.md' },
    parser_runs: [],
    arbitration: null,
    diagnostics: [],
    content_stream: [],
    pages: [{ page_number: 1, width_pt: 600, height_pt: 800, rotation: 0, ordered_content: [], unplaced_content: [], markdown_span: null }],
    tables: [],
    evidence_index: { anchors: [] },
  }
}

describe('boxEvidence', () => {
  it('parses synthetic box anchor page numbers', () => {
    expect(boxAnchorPage('b_p3_7200_10450_18100_11600')).toBe(3)
    expect(boxAnchorPage('a_p3_s0')).toBeNull()
    expect(boxAnchorPage('p3')).toBeNull()
    expect(boxAnchorPage('b_p0_1_2_3_4')).toBeNull()
  })

  it('builds synthetic anchors with matching occurrence IDs and preserves raw document immutability', () => {
    const doc = minimalDoc()
    const anchorId = 'b_p1_1000_2000_8000_3200_1000_3600_6000_4800'
    const source = {
      evidenceAnchorId: anchorId,
      valueBoxes: [
        { x0: 10, y0: 20, x1: 80, y1: 32 },
        { x0: 10, y0: 36, x1: 60, y1: 48 },
      ],
    }

    const anchor = boxEvidenceAnchor(doc, source)
    expect(anchor).not.toBeNull()
    expect(anchor?.anchor_id).toBe(anchorId)
    expect(anchor?.producer_observations.map(o => o.occurrence_id)).toEqual([`${anchorId}_0`, `${anchorId}_1`])
    expect(anchor?.producer_observations.map(o => o.page_number)).toEqual([1, 1])

    const augmented = withBoxEvidence(doc, [source, source])
    expect(augmented).not.toBe(doc)
    expect(doc.evidence_index.anchors).toHaveLength(0)
    expect(augmented.evidence_index.anchors).toHaveLength(1)

    // Already-present anchor is skipped cleanly.
    expect(withBoxEvidence(augmented, [source])).toBe(augmented)
  })

  it('returns raw document unchanged for empty, page-only, or out-of-page boxes', () => {
    const doc = minimalDoc()
    expect(withBoxEvidence(doc, [])).toBe(doc)
    expect(withBoxEvidence(doc, [{ evidenceAnchorId: 'p1' }])).toBe(doc)
    expect(withBoxEvidence(doc, [{
      evidenceAnchorId: 'b_p1_1000_2000_99999_3200',
      valueBoxes: [{ x0: 10, y0: 20, x1: 999.99, y1: 32 }],
    }])).toBe(doc)
    expect(withBoxEvidence(doc, [{
      evidenceAnchorId: 'b_p2_1000_2000_8000_3200',
      valueBoxes: [{ x0: 10, y0: 20, x1: 80, y1: 32 }],
    }])).toBe(doc)
    // Mixed valid + out-of-bounds boxes reject the whole anchor so occurrence IDs never shift.
    expect(boxEvidenceAnchor(doc, {
      evidenceAnchorId: 'b_p1_1000_2000_8000_3200',
      valueBoxes: [
        { x0: 10, y0: 20, x1: 80, y1: 32 },
        { x0: 10, y0: 20, x1: 999.99, y1: 32 },
      ],
    })).toBeNull()
  })

  it('preserves box geometry, page, and selected occurrence IDs across EDITED corrections and reviewed comparison', () => {
    const doc = minimalDoc()
    const anchorId = 'b_p1_1000_2000_8000_3200_1000_3600_6000_4800'
    const boxes = [
      { x0: 10, y0: 20, x1: 80, y1: 32 },
      { x0: 10, y0: 36, x1: 60, y1: 48 },
    ]
    const selectedOcc = `${anchorId}_1`
    const baseValue: RetainedValue = {
      id: 'val-1',
      fieldId: 'f-1',
      recordId: 'record-1',
      selectionId: 'selection-1',
      schemaRevisionId: 'schema-1',
      lineage: [],
      evidence: [],
      historicalCorrection: null,
      correctionCompatibility: 'compatible',
      node: { id: 'f-1', name: 'amount', type: 'string' },
      path: ['records', 0, 'amount'],
      modelValue: '100',
      processing: 'saved',
      grounding: 'grounded',
      links: [
        {
          resultPath: ['records', 0, 'amount'],
          evidenceAnchorId: anchorId,
          page: 1,
          precision: 'segment',
          verbatim: true,
          valueBoxes: boxes,
        },
      ],
      correction: {
        revision: 1,
        decision: {
          action: 'EDITED',
          value: '100.00',
          included: true,
          evidence: [{ anchorId, occurrenceIds: [selectedOcc] }],
        },
      },
    }

    const modelLink = modelEvidenceLink(baseValue)
    expect(modelLink).not.toBeNull()
    expect(modelLink?.valueBoxes).toEqual(boxes)
    expect(evidenceLinkForBasis(baseValue, 'model')).toEqual(modelLink)
    expect(valueOccurrences(withBoxEvidence(doc, modelLink ? [modelLink] : []), modelLink ? [modelLink] : [])).toHaveLength(2)

    const directLink = correctionEvidenceLink(baseValue, { anchorId, occurrenceIds: [selectedOcc] })
    const editedLink = valueEvidenceLink(baseValue)
    expect(editedLink).toEqual(directLink)
    expect(editedLink).toEqual({
      resultPath: ['records', 0, 'amount'],
      evidenceAnchorId: anchorId,
      occurrenceIds: [selectedOcc],
      valueBoxes: boxes,
      page: 1,
    })
    expect(boxEvidenceAnchor(doc, editedLink!)).not.toBeNull()
    const editedOccs = valueOccurrences(withBoxEvidence(doc, [editedLink!]), [editedLink!])
    expect(editedOccs.map(occ => occ.occurrenceId)).toEqual([selectedOcc])

    const reviewedLink = evidenceLinkForBasis(baseValue, 'reviewed')
    expect(reviewedLink).toEqual(editedLink)
    expect(valueOccurrences(doc, [reviewedLink!]).map(occ => occ.occurrenceId)).toEqual([selectedOcc])
    const focused = selectedEvidenceAnchor(doc, anchorId, reviewedLink!.occurrenceIds, reviewedLink!)
    expect(focused?.producer_observations.map(obs => obs.bbox)).toEqual([boxes[1]])
    expect(selectedEvidenceAnchor(doc, anchorId, ['unknown'], reviewedLink!)).toBeNull()
    expect(selectedEvidenceAnchor(doc, anchorId, undefined, modelLink!)?.producer_observations).toHaveLength(2)

    const absentEdited: RetainedValue = { ...baseValue, processing: 'absent' }
    expect(evidenceLinkForBasis(absentEdited, 'reviewed')).toEqual(editedLink)

    const unmatched = correctionEvidenceLink(baseValue, { anchorId: 'b_p1_10_20_30_40', occurrenceIds: ['b_p1_10_20_30_40_0'] })
    expect(unmatched).toEqual({
      resultPath: ['records', 0, 'amount'],
      evidenceAnchorId: 'b_p1_10_20_30_40',
      occurrenceIds: ['b_p1_10_20_30_40_0'],
    })

    const later = { ...baseValue, links: [] }
    expect(modelEvidenceLink(later)).toBeNull()
    expect(evidenceLinkForBasis(later, 'reviewed')).toEqual(editedLink)
    expect(durableRailRow(later, doc).page).toBe(1)
    expect(valueOccurrences(doc, [valueEvidenceLink(later)!]).map(occ => occ.occurrenceId)).toEqual([selectedOcc])
    expect(correctionEvidenceLink(later, { anchorId, occurrenceIds: [`${anchorId}_0`] }).valueBoxes).toBeUndefined()
    const invalid = { ...later, correction: {
      ...baseValue.correction!,
      decision: { ...baseValue.correction!.decision, evidence: [{ anchorId, occurrenceIds: [`${anchorId}_2`] }] },
    } }
    expect(valueEvidenceLink(invalid)?.valueBoxes).toBeUndefined()
    const row = durableRailRow(baseValue, doc)
    expect(row.page).toBe(1)
    expect(row.link).toEqual(editedLink)
  })

  it('does not underline an extracted word as Evidence for an edit in the same segment', () => {
    const path = ['records', 0, 'amount']
    const link = { resultPath: path, evidenceAnchorId: 'a_p1_s0', valueBoxes: [{ x0: 1, y0: 2, x1: 3, y1: 4 }] }
    expect(correctionEvidenceLink({ path, links: [link] }, { anchorId: 'a_p1_s0', occurrenceIds: ['chosen'] }))
      .toEqual({ resultPath: path, evidenceAnchorId: 'a_p1_s0', occurrenceIds: ['chosen'] })
  })
})
