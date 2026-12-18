import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { EvidenceLink } from 'extraction/durable-types'
import { decodeParsedDocument, type ParsedDocument } from 'extraction/parsed-document'
import DocumentMarkdown from '../../studio/src/DocumentMarkdown'
import { createSelectionChannel } from '../../studio/src/selectionChannel'
import { useEvidenceOverlays, type MarkInfo } from '../../studio/src/useEvidenceOverlays'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

// Stub browser-only PDF.js and static asset imports when testing in Node.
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

const { canHandlePdfEvidenceJump, selectEvidenceMarkKey } = await import('../ui/Pdf.tsx')

function sampleParsedDocument(): { document: ParsedDocument; markdown: string } {
  const markdown = 'Published 1891 in Rome.\n\n| Year |\n| --- |\n| 1870 |\n'
  const sha = 'a'.repeat(64)
  const document = decodeParsedDocument({
    schema_version: 'parsed_document.v2',
    document: {
      document_id: `document_${sha}`,
      content_sha256: sha,
      source: {
        kind: 'upload',
        original_filename: 'catalog.pdf',
        media_type: 'application/pdf',
        byte_size: 2048,
      },
      created_at: '2026-12-10T00:00:00Z',
      page_count: 1,
      language_hints: [],
      is_encrypted: false,
      input_profile: {
        file_kind: 'pdf',
        detected_mime: 'application/pdf',
        pdf_version: '1.7',
        has_text_layer: true,
        has_images: false,
      },
    },
    preprocessing: {
      preprocess_id: 'prep-1',
      profile: 'production_default',
      service_version: 'fixture',
      started_at: null,
      finished_at: null,
      status: 'completed',
      warnings: [],
    },
    page_count: 1,
    page_mapping_verified: true,
    artifacts: {
      source_ref: 'source.pdf',
      parsed_json_ref: 'parsed_document.json',
      markdown_ref: 'artifacts/document.llm.md',
    },
    parser_runs: [],
    arbitration: null,
    diagnostics: [],
    pages: [
      {
        page_number: 1,
        width_pt: 600,
        height_pt: 800,
        rotation: 0,
        ordered_content: ['b_p1_s0', 'b_p1_s1'],
        unplaced_content: [],
        markdown_span: { start: 0, end: markdown.length },
      },
    ],
    content_stream: [
      {
        kind: 'paragraph',
        parser: 'kei-exp',
        block_id: 'b_p1_s0',
        page_number: 1,
        text: 'Published 1891 in Rome.',
        markdown_span: { start: 0, end: 23 },
        bbox: { x0: 10, y0: 20, x1: 220, y1: 40 },
      },
      {
        kind: 'table',
        parser: 'kei-exp',
        block_id: 'b_p1_s1',
        page_number: 1,
        table_id: 't_p1_s1',
        markdown_span: { start: 25, end: 51 },
        bbox: { x0: 10, y0: 80, x1: 200, y1: 140 },
      },
    ],
    tables: [
      {
        table_id: 't_p1_s1',
        rows: 2,
        cols: 1,
        continuation: 'page_local',
        parser_attribution: {
          content_parser: { parser: 'kei-exp', version: null },
          structure_parser: { parser: 'kei-exp', version: null },
          geometry_parser: { parser: 'kei-exp', version: null },
        },
        spans: [
          {
            page_number: 1,
            producer_table_ref: null,
            page_local_row_start: 0,
            page_local_row_end: 1,
            page_local_col_count: 1,
          },
        ],
        cells: [
          {
            cell_id: 'c_0_0',
            row: 0,
            column: 0,
            rowspan: 1,
            colspan: 1,
            role: 'header',
            text: 'Year',
            bbox: { x0: 10, y0: 80, x1: 200, y1: 110 },
            evidence_anchor_id: 'a_p1_s1_r0_c0',
          },
          {
            cell_id: 'c_1_0',
            row: 1,
            column: 0,
            rowspan: 1,
            colspan: 1,
            role: 'data',
            text: '1870',
            bbox: { x0: 10, y0: 110, x1: 200, y1: 140 },
            evidence_anchor_id: 'a_p1_s1_r1_c0',
          },
        ],
      },
    ],
    evidence_index: {
      anchors: [
        {
          kind: 'text',
          anchor_id: 'a_p1_s0',
          content_sha256: sha,
          preprocess_id: 'prep-1',
          block_id: 'b_p1_s0',
          markdown_span: { start: 0, end: 23 },
          producer_observations: [
            {
              occurrence_id: 'o_p1_s0',
              page_number: 1,
              producer_ref: 'p1_s0',
              bbox: { x0: 10, y0: 20, x1: 220, y1: 40 },
            },
          ],
        },
        {
          kind: 'table_cell',
          anchor_id: 'a_p1_s1_r0_c0',
          content_sha256: sha,
          preprocess_id: 'prep-1',
          logical_table_id: 't_p1_s1',
          cell_id: 'c_0_0',
          canonical_row: 0,
          canonical_column: 0,
          producer_observations: [
            {
              occurrence_id: 'o_p1_s1_r0_c0',
              page_number: 1,
              producer_ref: 'p1_s1_r0_c0',
              row_offset: 0,
              column_offset: 0,
              row_span: 1,
              column_span: 1,
              bbox: { x0: 10, y0: 80, x1: 200, y1: 110 },
            },
          ],
        },
        {
          kind: 'table_cell',
          anchor_id: 'a_p1_s1_r1_c0',
          content_sha256: sha,
          preprocess_id: 'prep-1',
          logical_table_id: 't_p1_s1',
          cell_id: 'c_1_0',
          canonical_row: 1,
          canonical_column: 0,
          producer_observations: [
            {
              occurrence_id: 'o_p1_s1_r1_c0',
              page_number: 1,
              producer_ref: 'p1_s1_r1_c0',
              row_offset: 1,
              column_offset: 0,
              row_span: 1,
              column_span: 1,
              bbox: { x0: 10, y0: 110, x1: 200, y1: 140 },
            },
          ],
        },
      ],
    },
  })
  return { document, markdown }
}

function setupJsdom() {
  const studioRequire = createRequire(new URL('../../studio/package.json', import.meta.url))
  const { JSDOM } = studioRequire('jsdom') as {
    JSDOM: new (html: string, opts?: { url?: string; pretendToBeVisual?: boolean }) => { window: Window & Record<string, unknown> }
  }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://tauri.localhost/',
    pretendToBeVisual: true,
  })
  const win = dom.window
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Element: globalThis.Element,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    getComputedStyle: globalThis.getComputedStyle,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Element: win.Element,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })

  return {
    win,
    container: win.document.getElementById('root')!,
    cleanup() {
      ;(dom.window as unknown as { close?: () => void }).close?.()
      Object.assign(globalThis, {
        window: saved.window,
        document: saved.document,
        HTMLElement: saved.HTMLElement,
        Node: saved.Node,
        Element: saved.Element,
        Event: saved.Event,
        CustomEvent: saved.CustomEvent,
        getComputedStyle: saved.getComputedStyle,
        IS_REACT_ACT_ENVIRONMENT: saved.IS_REACT_ACT_ENVIRONMENT,
      })
      if (saved.navigator) {
        Object.defineProperty(globalThis, 'navigator', saved.navigator)
      }
    },
  }
}

test('selectEvidenceMarkKey prioritizes active selection, sibling part, correction mark, and fallback first key', () => {
  assert.equal(selectEvidenceMarkKey(['v1', 'v2'], 'v2'), 'v2')
  assert.equal(selectEvidenceMarkKey(['v1#["records",0,"items",0,"year"]', 'v2'], 'v1'), 'v1#["records",0,"items",0,"year"]')
  assert.equal(selectEvidenceMarkKey(['v2', 'v1#correction'], 'v1'), 'v1#correction')
  assert.equal(selectEvidenceMarkKey(['v2', 'v3'], 'v1'), 'v2')
  assert.equal(selectEvidenceMarkKey([], 'v1'), null)
})

test('canHandlePdfEvidenceJump defers PDF jumps until target source revision PDF viewer is loaded and ready (#17)', () => {
  // Revision mismatch -> wait (must not mark jump handled against outgoing PDF).
  assert.equal(canHandlePdfEvidenceJump({
    request: { sourceRevisionId: 'src-rev-1' },
    displayedId: 'src-rev-2',
    documentView: 'pdf',
    hasViewer: true,
    loadStatus: 'ready',
  }), 'wait')
  // Target revision mounted but PDF still loading -> wait.
  assert.equal(canHandlePdfEvidenceJump({
    request: { sourceRevisionId: 'src-rev-1' },
    displayedId: 'src-rev-1',
    documentView: 'pdf',
    hasViewer: true,
    loadStatus: 'loading',
  }), 'wait')
  // Viewer not yet mounted -> wait.
  assert.equal(canHandlePdfEvidenceJump({
    request: { sourceRevisionId: 'src-rev-1' },
    displayedId: 'src-rev-1',
    documentView: 'pdf',
    hasViewer: false,
    loadStatus: 'ready',
  }), 'wait')
  // Still switching away from Markdown view -> wait.
  assert.equal(canHandlePdfEvidenceJump({
    request: { sourceRevisionId: 'src-rev-1' },
    displayedId: 'src-rev-1',
    documentView: 'markdown',
    hasViewer: true,
    loadStatus: 'ready',
  }), 'wait')
  // Target revision loaded and ready in PDF view -> execute!
  assert.equal(canHandlePdfEvidenceJump({
    request: { sourceRevisionId: 'src-rev-1' },
    displayedId: 'src-rev-1',
    documentView: 'pdf',
    hasViewer: true,
    loadStatus: 'ready',
  }), 'execute')
  // Load error -> drop so effect does not spin.
  assert.equal(canHandlePdfEvidenceJump({
    request: { sourceRevisionId: 'src-rev-1' },
    displayedId: 'src-rev-1',
    documentView: 'pdf',
    hasViewer: false,
    loadStatus: 'error',
  }), 'drop')
})

test('Studio DocumentMarkdown renders text & table-cell evidence marks, compare focus, and selection clicks against Desktop ParsedDocument', async () => {
  const env = setupJsdom()
  const root = createRoot(env.container)
  const { document, markdown } = sampleParsedDocument()
  const selection = createSelectionChannel()
  const describe = new Map<string, MarkInfo>([
    ['row-0:year', { name: 'year', value: '1891', word: null, style: 'link', color: 'var(--color-ev-1)' }],
    ['row-1:table#["year"]', { name: 'entries › #1 › year', value: '1870', word: null, style: 'link', color: 'var(--color-ev-2)' }],
  ])
  selection.publish({
    marks: {
      extractionId: 'ext-1',
      selected: 'row-0:year',
      describe,
      savedLinks: [
        {
          key: 'row-0:year',
          link: {
            resultPath: ['records', 0, 'year'],
            evidenceAnchorId: 'a_p1_s0',
            page: 1,
            verbatim: true,
            quote: '1891',
          } as EvidenceLink,
        },
        {
          key: 'row-1:table#["year"]',
          link: {
            resultPath: ['records', 0, 'entries', 0, 'year'],
            evidenceAnchorId: 'a_p1_s1_r1_c0',
            page: 1,
            precision: 'cell',
            verbatim: true,
            location: {
              raw: '1870',
              textSpans: [{ segment: 'p1_s1', cell: 'r1_c0', start: 19, end: 23 }],
            },
          } as EvidenceLink,
        },
      ],
      records: [],
      occurrences: [],
      currentOccurrence: 0,
    },
  })

  const clicked: string[][] = []
  try {
    await React.act(async () => {
      root.render(
        React.createElement(DocumentMarkdown, {
          markdown,
          document,
          selection,
          extractionId: 'ext-1',
          active: true,
          marksShown: true,
          compareFocusAnchorId: null,
          onSelect: keys => clicked.push(keys),
        }),
      )
    })

    const textMark = env.container.querySelector('[data-evidence-anchor-id="a_p1_s0"]') as HTMLElement | null
    assert.ok(textMark, 'text anchor a_p1_s0 must render an interactive evidence mark')
    assert.ok(textMark.textContent?.includes('1891'))
    await React.act(async () => { textMark.click() })
    assert.deepEqual(clicked, [['row-0:year']])

    const tableMark = env.container.querySelector('[data-evidence-anchor-id="a_p1_s1_r1_c0"]') as HTMLElement | null
    assert.ok(tableMark, 'table cell anchor a_p1_s1_r1_c0 must render in DocumentMarkdown')

    // Compare mode focuses a_p1_s0 cleanly in Markdown without needing results marks active.
    await React.act(async () => {
      root.render(
        React.createElement(DocumentMarkdown, {
          markdown,
          document,
          selection,
          extractionId: 'ext-1',
          active: false,
          marksShown: true,
          compareFocusAnchorId: 'a_p1_s0',
          onSelect: keys => clicked.push(keys),
        }),
      )
    })
    const focusedAnchor = env.container.querySelector('[data-evidence-anchor-id="a_p1_s0"].parsed-evidence-focus')
    assert.ok(focusedAnchor, 'compareFocusAnchorId must mark focused anchor')
  } finally {
    await React.act(async () => { root.unmount() })
    env.cleanup()
  }
})

test('Studio useEvidenceOverlays paints valueBoxes, coarse bboxes, record blocks, and dimming veils over Desktop ParsedDocument', async () => {
  const env = setupJsdom()
  const root = createRoot(env.container)
  const { document, markdown } = sampleParsedDocument()
  const selection = createSelectionChannel()

  const containerDiv = env.win.document.createElement('div')
  const pageDiv = env.win.document.createElement('div')
  pageDiv.className = 'page'
  pageDiv.dataset.pageNumber = '1'
  containerDiv.append(pageDiv)
  env.win.document.body.append(containerDiv)
  const overviewDiv = env.win.document.createElement('div')
  env.win.document.body.append(overviewDiv)

  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const viewer = {
    container: containerDiv,
    currentPageNumber: 1,
    pagesCount: 1,
    eventBus: {
      on(name: string, fn: (...args: unknown[]) => void) {
        let set = listeners.get(name)
        if (!set) { set = new Set(); listeners.set(name, set) }
        set.add(fn)
      },
      off(name: string, fn: (...args: unknown[]) => void) {
        listeners.get(name)?.delete(fn)
      },
    },
    getPageView() {
      return {
        pdfPage: {},
        div: pageDiv,
        renderingState: 3,
        viewport: {
          scale: 1,
          width: 600,
          height: 800,
          convertToViewportRectangle: ([x0, y0, x1, y1]: number[]) => [x0, y0, x1, y1],
          clone: () => ({ width: 600, height: 800 }),
        },
      }
    },
  }

  const link: EvidenceLink = {
    resultPath: ['records', 0, 'year'],
    evidenceAnchorId: 'a_p1_s0',
    page: 1,
    precision: 'segment',
    verbatim: true,
    valueBoxes: [{ x0: 80, y0: 22, x1: 120, y1: 38 }],
  } as EvidenceLink

  selection.publish({
    marks: {
      extractionId: 'ext-1',
      selected: 'row-0:year',
      describe: new Map<string, MarkInfo>([
        ['row-0:year', { name: 'year', value: '1891', word: null, style: 'link', color: 'var(--color-ev-1)' }],
      ]),
      savedLinks: [{ key: 'row-0:year', link }],
      records: [],
      occurrences: [],
      currentOccurrence: 0,
    },
    dim: link,
  })

  function Harness() {
    useEvidenceOverlays({
      containerRef: { current: containerDiv },
      viewer: viewer as never,
      parsedDocument: document,
      markdown,
      extractionId: 'ext-1',
      active: true,
      marksShown: true,
      selection,
      onSelect: () => {},
      overviewRef: { current: overviewDiv },
    })
    return null
  }

  try {
    await React.act(async () => {
      root.render(React.createElement(Harness))
    })
    const paintedMarks = pageDiv.querySelectorAll('button.evidence-mark')
    assert.ok(paintedMarks.length >= 1, 'useEvidenceOverlays must paint at least one PDF evidence mark')
    const dimVeils = pageDiv.querySelectorAll('.evidence-dim')
    assert.ok(dimVeils.length >= 1, 'useEvidenceOverlays must paint dimming veils around dimmed passage')
    const word = pageDiv.querySelector<HTMLElement>('.evidence-value-mark')!
    assert.equal(word.dataset.valueAnchorId, link.evidenceAnchorId)
    assert.equal(word.dataset.resultPath, JSON.stringify(link.resultPath))
    assert.ok(Math.abs(parseFloat(word.style.left) - 80 / 600 * 100) < 0.001)
    assert.ok(Math.abs(parseFloat(word.style.width) - 40 / 600 * 100) < 0.001)

    // A scan with no verified word coordinates must keep the actual block.
    // The previously displayed word must not survive the next publication.
    const coarse = { ...link, valueBoxes: undefined }
    await React.act(async () => {
      selection.publish({
        marks: { ...selection.snapshot().marks!, savedLinks: [{ key: 'row-0:year', link: coarse }] },
        dim: coarse,
      })
    })
    assert.equal(pageDiv.querySelector('.evidence-value-mark'), null)
    const block = pageDiv.querySelector<HTMLElement>('button.evidence-mark')!
    assert.equal(block.classList.contains('valued'), false)
    assert.ok(Math.abs(parseFloat(block.style.left) - 10 / 600 * 100) < 0.001)
    assert.equal(parseFloat(block.style.width), 35)
  } finally {
    await React.act(async () => { root.unmount() })
    containerDiv.remove()
    overviewDiv.remove()
    env.cleanup()
  }
})
