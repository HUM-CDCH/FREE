import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as React from 'react'
import type { Page } from '../src/reviews.ts'
import type { Hit, Mark } from '../ui/Review.tsx'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

// Stub browser-only PDF.js and static asset imports when testing pure U12c helpers in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/usePdfViewer.ts') || url.includes('pdfjs-dist')) {
      return {
        shortCircuit: true,
        format: 'module',
        source: 'export const RenderingStates = { FINISHED: 3 }; export function usePdfViewer() { return {} } export default {}',
      }
    }
    return nextLoad(url, context)
  },
})

const { project } = await import('../ui/Review.tsx')
const { boxStyle, dimBands, rectangles, shouldExitMarkdown } = await import('../ui/Pdf.tsx')

function samplePage(): Page {
  return {
    version: 1,
    revision: 0,
    remaining: 0,
    finalized: false,
    values: [
      {
        id: 'row-0-year',
        recordId: 'rec-0',
        fieldId: 'year',
        path: ['records', 0, 'year'],
        modelValue: 1891,
        selectionId: 'sel-1',
        schemaRevisionId: 'sch-1',
        processing: 'saved',
        grounding: 'grounded',
        node: { id: 'year', name: 'year', type: 'integer' },
        evidence: [
          {
            anchorId: 'a_p1_s1',
            producer: {
              path: ['records', 0, 'year'],
              page: 1,
              segment: 'p1_s1',
              raw: '1891',
              spans: [{ segment: 'p1_s1', start: 0, end: 4 }],
              verbatim: true,
              support: 'literal',
              value_boxes_pt: [[10, 20, 40, 35]],
              bbox_pt: [5, 15, 200, 45],
            },
          },
        ],
        lineage: [],
      },
      {
        id: 'row-1-year',
        recordId: 'rec-1',
        fieldId: 'year',
        path: ['records', 1, 'year'],
        modelValue: 1891,
        selectionId: 'sel-1',
        schemaRevisionId: 'sch-1',
        processing: 'saved',
        grounding: 'grounded',
        node: { id: 'year', name: 'year', type: 'integer' },
        excerpt: { before: 'Published ', after: ' in Rome' },
        evidence: [
          {
            anchorId: 'a_p1_s2',
            producer: {
              path: ['records', 1, 'year'],
              page: 1,
              segment: 'p1_s2',
              raw: '1891',
              spans: [{ segment: 'p1_s2', start: 10, end: 14 }],
              verbatim: true,
              support: 'literal',
              // Fallback bbox_pt only (no value_boxes_pt) -> coarse area warning + excerpt.
              bbox_pt: [10, 80, 140, 95],
            },
          },
        ],
        lineage: [],
      },
      {
        id: 'ungrounded-note',
        recordId: 'rec-0',
        fieldId: 'note',
        path: ['records', 0, 'note'],
        modelValue: 'Missing quote',
        selectionId: 'sel-1',
        schemaRevisionId: 'sch-1',
        processing: 'saved',
        grounding: 'ungrounded',
        node: { id: 'note', name: 'note', type: 'string' },
        evidence: [],
        lineage: [],
      },
      {
        id: 'table-val',
        recordId: 'rec-0',
        fieldId: 'entries',
        path: ['records', 0, 'entries'],
        modelValue: [{ year: 1870 }],
        selectionId: 'sel-1',
        schemaRevisionId: 'sch-1',
        processing: 'saved',
        grounding: 'grounded',
        node: {
          id: 'entries',
          name: 'entries',
          type: 'list',
          itemType: 'object',
          fields: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        evidence: [
          {
            anchorId: 'a_p2_s1',
            producer: {
              path: ['records', 0, 'entries', 0, 'year'],
              page: 2,
              segment: 'p2_s1',
              raw: '1870',
              spans: [{ segment: 'p2_s1', start: 0, end: 4 }],
              verbatim: true,
              support: 'literal',
              value_boxes_pt: [[50, 60, 90, 75]],
            },
          },
        ],
        lineage: [],
      },
    ],
  } as unknown as Page
}

test('project keeps available anchors only, preserves coarse-area warning and excerpt, and formats cell hover names', () => {
  const projected = project(samplePage())

  // Ungrounded value with no evidence produces zero citations and zero PDF marks.
  assert.equal(projected.citations.get('ungrounded-note'), undefined)
  assert.equal(projected.all.some(hit => hit.key === 'ungrounded-note'), false)

  // Coarse-area fallback preserves area: true and exact excerpt.
  const coarseHits = projected.citations.get('row-1-year') ?? []
  assert.equal(coarseHits.length, 1)
  assert.equal(coarseHits[0].kind, 'exact')
  assert.equal(coarseHits[0].area, true)
  assert.deepEqual(coarseHits[0].excerpt, { before: 'Published ', after: ' in Rome' })

  // Table cell formats human-readable cell hover label and binds partKey.
  const cellHit = projected.all.find(hit => hit.key === 'table-val')
  assert.ok(cellHit)
  assert.ok(cellHit.partKey)
  assert.equal(cellHit.name, 'entries › #1 › year')
})

test('rectangles disambiguate coincident scalar values on distinct boxes and retain co-owners only on identical boxes', () => {
  const projected = project(samplePage())
  const row0 = projected.citations.get('row-0-year')![0]
  const row1 = projected.citations.get('row-1-year')![0]

  const mark: Mark = {
    extractionId: 'job-1',
    all: projected.all,
    focus: false,
    target: { hit: row0, navigate: true },
  }

  const page1 = rectangles(mark, true, 2).get(1)!
  assert.equal(page1.size, 2)
  const rect0 = page1.get('10,20,40,35')!
  const rect1 = page1.get('10,80,140,95')!
  assert.deepEqual([...rect0.keys], ['row-0-year'])
  assert.equal(rect0.selected, true)
  assert.deepEqual([...rect1.keys], ['row-1-year'])
  assert.equal(rect1.selected, false)

  // Isolated mode hides other boxes on the page, while retaining genuine co-owners on the exact same box.
  const coOwner: Hit = { ...row0, key: 'co-owner-id', name: 'alternate year', occurrence: 0 }
  const isolated = rectangles({ ...mark, all: [...projected.all, coOwner] }, false, 2).get(1)!
  assert.equal(isolated.size, 1)
  assert.deepEqual([...isolated.get('10,20,40,35')!.keys].sort(), ['co-owner-id', 'row-0-year'])
  assert.deepEqual([...isolated.get('10,20,40,35')!.names].sort(), ['alternate year', 'year'])
})

test('rectangles and boxStyle validate geometry, support rotated viewports, and dimBands leave a 24pt halo clear', () => {
  const invalidHit: Hit = {
    kind: 'exact',
    page: 1,
    boxes: [[10, 10, 10, 20], [20, 30, 10, 40], [Number.NaN, 0, 10, 10]],
    key: 'bad',
    name: 'bad',
    occurrence: 0,
  }
  const outOfRangeHit: Hit = {
    kind: 'exact',
    page: 9,
    boxes: [[10, 10, 40, 20]],
    key: 'oob',
    name: 'oob',
    occurrence: 0,
  }
  const empty = rectangles({ extractionId: 'job-1', all: [invalidHit, outOfRangeHit], focus: false }, true, 2)
  assert.equal(empty.size, 0)

  // Rotated landscape viewport (792x612) maps top-left box coordinates proportionally.
  assert.deepEqual(boxStyle([79.2, 61.2, 158.4, 122.4], 792, 612), {
    position: 'absolute',
    left: '10%',
    top: '10%',
    width: '10%',
    height: '10%',
  })

  // One-by-one dimming leaves [76..224] x [76..144] clear on a 600x800 page (24pt halo around [100,100,200,120]).
  const bands = dimBands([[100, 100, 200, 120]], 600, 800)
  assert.deepEqual(bands, [
    [0, 0, 600, 76],
    [0, 76, 76, 144],
    [224, 76, 600, 144],
    [0, 144, 600, 800],
  ])
})

test('shouldExitMarkdown suppresses Markdown exit when rail is collapsed or navigation is false', () => {
  assert.equal(shouldExitMarkdown(false, { navigate: true }), false)
  assert.equal(shouldExitMarkdown(false, { navigate: false }), false)
  assert.equal(shouldExitMarkdown(true, { navigate: false }), false)
  assert.equal(shouldExitMarkdown(true, undefined), false)
  assert.equal(shouldExitMarkdown(true, { navigate: true }), true)
})
