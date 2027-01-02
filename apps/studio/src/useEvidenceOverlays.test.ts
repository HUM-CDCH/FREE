// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeParsedDocument } from 'extraction/parsed-document'
import type { EvidenceLink } from 'extraction/durable-types'
import parsedFixture from './assets/parsed_document.v2.json'
import { useEvidenceOverlays, type MarkInfo, type RailMarkState } from './useEvidenceOverlays'
import { useLayoutEffect, useState } from 'react'
import { createSelectionChannel, type SelectionChannel } from './selectionChannel'
import { sourceEvidenceLinks, verifiedEvidenceBbox } from './evidenceNavigation'
import { withBoxEvidence } from './boxEvidence'

// Publish fixtures through the same channel as Results. Rerenders model a new durable read, never a painter-only input.
type RailMarks = RailMarkState & { onSelect: (keys: string[], element: HTMLElement) => void }
const ignoreSelection = () => {}
function usePublishedEvidence({ marks = null, dimLink = null, attempt, hoverChannel, ...options }:
  Omit<Parameters<typeof useEvidenceOverlays>[0], 'selection' | 'onSelect' | 'extractionId'> & {
    marks?: RailMarks | null; dimLink?: EvidenceLink | null; attempt: { extractionId: string } | null; hoverChannel?: SelectionChannel
  }) {
  const [ownChannel] = useState(createSelectionChannel)
  const selection = hoverChannel ?? ownChannel, extractionId = attempt?.extractionId ?? 'evidence-test'
  useLayoutEffect(() => {
    selection.publish({ marks: marks ? { ...marks, extractionId } : dimLink ? {
      extractionId, describe: new Map(), selected: null, savedLinks: [],
    } : null, dim: dimLink })
  }, [selection, marks, dimLink, extractionId])
  return useEvidenceOverlays({ ...options, extractionId, selection, onSelect: marks?.onSelect ?? ignoreSelection })
}

function layOutOccurrence(container: HTMLElement, parsed: ReturnType<typeof decodeParsedDocument>, target: DOMRect) {
  const occurrence = parsed.evidence_index.anchors[0]!.producer_observations[0]!
  const bbox = verifiedEvidenceBbox(parsed, occurrence)!, meta = parsed.pages.find(page => page.page_number === occurrence.page_number)!
  const page = container.querySelector<HTMLElement>('.page')!
  const width = target.width / (bbox.x1 - bbox.x0) * meta.width_pt
  const height = target.height / (bbox.y1 - bbox.y0) * meta.height_pt
  Object.defineProperties(page, { clientWidth: { value: width, configurable: true }, clientHeight: { value: height, configurable: true } })
  page.getBoundingClientRect = () => new DOMRect(target.left - bbox.x0 / meta.width_pt * width,
    target.top - bbox.y0 / meta.height_pt * height, width, height)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('focused Evidence navigation', () => {
  it('lights only the current direct box even when another occurrence contains it', () => {
    const anchorId = 'b_p1_1000_2000_8000_3200_2000_2100_6000_3100'
    const link = { resultPath: ['records', 0, 'amount'], evidenceAnchorId: anchorId, page: 1, valueBoxes: [
      { x0: 10, y0: 20, x1: 80, y1: 32 }, { x0: 20, y0: 21, x1: 60, y1: 31 },
    ] }
    const parsedDocument = withBoxEvidence(decodeParsedDocument(parsedFixture), [link])
    const container = document.createElement('div')
    container.innerHTML = '<div class="page" data-page-number="1"></div>'
    document.body.append(container)
    const key = 'amount'
    const occurrences = [0, 1].map(index => ({ key, anchorId, occurrenceId: `${anchorId}_${index}`, index, total: 2 }))
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: null, parsedDocument, attempt: null, active: true,
      marks: { describe: new Map([[key, { name: key, value: '100', word: null, style: 'link' }]]),
        selected: key, savedLinks: [{ key, link }], occurrences, currentOccurrence: 1, onSelect: ignoreSelection },
    }))
    const current = container.querySelectorAll<HTMLElement>('.parsed-evidence-value.current')
    expect(Array.from(current, mark => mark.dataset.occurrenceId)).toEqual([`${anchorId}_1`])
  })

  it('outlines selected attribution context without adding it to another value\'s click targets', () => {
    const parsed = decodeParsedDocument(parsedFixture), original = parsed.evidence_index.anchors.find(anchor => anchor.kind === 'text')!
    const anchors = [0, 1].map(index => ({ ...original, anchor_id: `a_p1_s${index}`,
      producer_observations: original.producer_observations.map(occurrence => ({ ...occurrence, occurrence_id: `${occurrence.occurrence_id}-${index}` })),
    }))
    const parsedDocument = { ...parsed, evidence_index: { ...parsed.evidence_index, anchors } }
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchors[0].producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const onSelect = vi.fn(), describe = new Map<string, MarkInfo>([
      ['name', { name: 'Name', value: 'Book', word: null, style: 'link' }],
      ['year', { name: 'Year', value: '1901', word: null, style: 'link' }],
    ])
    const links = [...describe.keys()].flatMap((key, index) => sourceEvidenceLinks({
      resultPath: ['records', 0, key], evidenceAnchorId: anchors[index].anchor_id, precision: 'segment',
      contextSpans: [{ segment: `p1_s${1 - index}`, start: 0, end: 10 }],
    }, new Set(anchors.map(anchor => anchor.anchor_id))).map(link => ({ key, link })))
    const { rerender } = renderHook(({ savedLinks }) => usePublishedEvidence({
      containerRef: { current: container }, viewer: null, parsedDocument, attempt: null, active: true,
      marks: { describe, selected: 'name', savedLinks, onSelect },
    }), { initialProps: { savedLinks: links } })
    const year = container.querySelector<HTMLElement>('button[aria-label="Year: 1901"]')!
    expect(year).not.toBeNull()
    expect(year.getAttribute('aria-current')).toBeNull()
    fireEvent.click(year)
    expect(onSelect).toHaveBeenCalledWith(['year'], year)
    rerender({ savedLinks: links.filter(each => each.key === 'name') })
    const context = container.querySelector<HTMLElement>(`[data-evidence-anchor-id="${anchors[1].anchor_id}"]`)!
    expect(context.classList.contains('parsed-evidence-focus')).toBe(true)
    expect(context.tagName).toBe('DIV')
    expect(context.style.pointerEvents).toBe('none')
  })

  it.each([null, 'name'])('outlines context on the value\'s own segment once, adding no click target or value box, with %s selected', selected => {
    const parsed = decodeParsedDocument(parsedFixture)
    const anchor = { ...parsed.evidence_index.anchors.find(anchor => anchor.kind === 'text')!, anchor_id: 'a_p1_s0' }
    const parsedDocument = { ...parsed, evidence_index: { ...parsed.evidence_index, anchors: [anchor] } }
    const page = anchor.producer_observations[0].page_number
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${page}"></div>`
    document.body.append(container)
    const box = verifiedEvidenceBbox(parsedDocument, anchor.producer_observations[0])!
    const describe = new Map<string, MarkInfo>([
      ['name', { name: 'Name', value: 'Smith', word: null, style: 'link' }],
      ['year', { name: 'Year', value: '1901', word: null, style: 'link' }],
    ])
    // Both values and their shared record range lie in one segment.
    const savedLinks = [...describe.keys()].flatMap(key => sourceEvidenceLinks({
      resultPath: ['records', 0, key], evidenceAnchorId: anchor.anchor_id, precision: 'segment', valueBoxes: [box],
      contextSpans: [{ segment: 'p1_s0', start: 0, end: 1 }],
    }, new Set([anchor.anchor_id])).map(link => ({ key, link })))
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: null, parsedDocument, attempt: null, active: true,
      marks: { describe, selected, savedLinks, onSelect: vi.fn() },
    }))
    const blocks = [...container.querySelectorAll<HTMLElement>(`[data-evidence-anchor-id="${anchor.anchor_id}"]`)]
    const shownHere = anchor.producer_observations.filter(each => each.page_number === page && verifiedEvidenceBbox(parsedDocument, each))
    expect(blocks.map(each => each.dataset.occurrenceId)).toEqual(shownHere.map(each => each.occurrence_id))
    for (const block of blocks) {
      expect(block.tagName).toBe('BUTTON')
      expect(JSON.parse(block.dataset.hoverKeys!)).toEqual(['name', 'year'])
      expect(block.classList.contains('parsed-evidence-focus')).toBe(selected !== null)
    }
    expect(container.querySelectorAll('.parsed-evidence-value')).toHaveLength(2)
  })

  it('repaints after a PDF page reset and releases the focus listener on selection and source changes', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    container.scrollTo = vi.fn()
    document.body.append(container)
    const listeners = new Set<() => void>()
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: {
      on: (_event: string, paint: () => void) => listeners.add(paint),
      off: (_event: string, paint: () => void) => listeners.delete(paint),
    } }
    const containerRef = { current: container }, viewerRef = { current: viewer as never }
    const { result, rerender } = renderHook(({ document }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument: document, attempt: null,
      active: false,
    }), { initialProps: { document: parsedDocument as typeof parsedDocument | null } })

    act(() => result.current(anchor))
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    container.querySelector('.page')!.replaceChildren()
    act(() => listeners.forEach((paint) => paint()))
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    act(() => result.current(anchor))
    expect(listeners.size).toBe(3)
    await rerender({ document: null })
    expect(listeners.size).toBe(0)
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
  })

  it.each([300, 2000])('centers off-screen columns when the passage is at y=%i', async (top) => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    container.scrollLeft = 20
    container.scrollTop = 100
    container.scrollTo = vi.fn()
    layOutOccurrence(container, parsedDocument, new DOMRect(900, top, 200, 40))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('parsed-evidence-focus')
        ? new DOMRect(900, top, 200, 40)
        : new DOMRect(10, 20, 500, 600)
    })
    const { result } = renderHook(() => usePublishedEvidence({
      containerRef: { current: container },
      viewer: { scrollPageIntoView: vi.fn() } as never,
      parsedDocument,
      attempt: null,
      active: false,
    }))

    act(() => result.current(anchor))

    expect(container.scrollTo).toHaveBeenCalledWith({
      left: 760,
      top: 100 + top - 300,
      behavior: 'auto',
    })
  })

  // Narrowing to the quote in the text layer failed its safety gate (ADR 0029): a link's spans or location never narrow.
  it.each([
    ['grounding spans', { grounding: { textSpans: [{ segment: 's1', start: 11, end: 16 }] } }],
    ['an Article location', { location: { textSpans: [{ segment: 's1', start: 11, end: 16 }], raw: 'Gamma' } }],
  ])('outlines the whole block for a link with %s on a text layer, and never scrolls again on a repaint', async (_, quote) => {
    const block = 'Alpha Beta Gamma'
    const parsedDocument = decodeParsedDocument(JSON.parse(JSON.stringify(parsedFixture).replaceAll('"bundled-anchor"', '"a_s1"').replace('"Unit 7"', JSON.stringify(block))))
    const anchor = parsedDocument.evidence_index.anchors[0]!
    const occurrence = anchor.producer_observations[0]!, bbox = verifiedEvidenceBbox(parsedDocument, occurrence)!
    const page = parsedDocument.pages.find((each) => each.page_number === occurrence.page_number)!
    const link = { resultPath: ['records', 0, 'gamma'], evidenceAnchorId: anchor.anchor_id, precision: 'segment', ...quote } as EvidenceLink
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${occurrence.page_number}"><div class="textLayer"><span>${block}</span></div></div>`
    container.scrollTo = vi.fn()
    document.body.append(container)
    const listeners = new Map<string, () => void>()
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: {
      on: (event: string, paint: () => void) => listeners.set(event, paint), off: (event: string) => listeners.delete(event) } }
    // The block's focus shows in the pane; a text layer in page points holds the block's text in one span over its box,
    // and a range's rect spans its characters, so a narrowing hook would find the quote.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('parsed-evidence-focus') ? new DOMRect(10, 100, 200, 60)
        : this.classList.contains('textLayer') ? new DOMRect(0, 0, page.width_pt, page.height_pt)
          : this.tagName === 'SPAN' ? new DOMRect(bbox.x0, bbox.y0, bbox.x1 - bbox.x0, bbox.y1 - bbox.y0) : new DOMRect(0, 0, 500, 600)
    })
    let range = [0, 0]
    vi.spyOn(document, 'createRange').mockImplementation(() => ({
      setStart: (_: Node, at: number) => { range = [at, range[1]!] }, setEnd: (_: Node, at: number) => { range = [range[0]!, at] },
      getClientRects: () => [new DOMRect(bbox.x0 + range[0]!, bbox.y0, range[1]! - range[0]!, 10)],
    }) as unknown as Range)
    const { result } = renderHook(() => usePublishedEvidence({ containerRef: { current: container }, viewer: viewer as never,
      parsedDocument, attempt: null, active: false }))

    act(() => result.current(anchor, link))
    const focus = () => container.querySelector<HTMLElement>('.parsed-evidence-focus')!
    expect(parseFloat(focus().style.left)).toBeCloseTo((bbox.x0 / page.width_pt) * 100)
    expect(parseFloat(focus().style.width)).toBeCloseTo(((bbox.x1 - bbox.x0) / page.width_pt) * 100)
    expect([...listeners.keys()]).toEqual(['pagesinit', 'pagerendered', 'scalechanging'])
    const blockBox = focus().style.cssText
    act(() => listeners.get('pagerendered')!())
    expect(focus().style.cssText).toBe(blockBox)
    expect(container.scrollTo).not.toHaveBeenCalled()
  })
})

describe('saved Evidence marks across reads', () => {
  function viewerWithPage(anchor: ReturnType<typeof decodeParsedDocument>['evidence_index']['anchors'][number]) {
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    container.scrollTo = vi.fn()
    document.body.append(container)
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: { on: vi.fn(), off: vi.fn() } }
    // Stable refs keep a poll from looking like a different viewer.
    return { container, viewer, containerRef: { current: container }, viewerRef: { current: viewer as never } }
  }
  const running = { extractionId: 'x-1' }



  it('keeps a shared occurrence provisional until every highlighted value is verified', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]!
    const { container, containerRef, viewerRef } = viewerWithPage(anchor)
    const verified = { name: 'title', value: 'Unit 7', word: null, style: 'link' as const }
    const preview = { ...verified, name: 'unit (preview, not verified)', style: 'preview' as const }
    const describe = new Map<string, typeof verified | typeof preview>([['title', verified], ['unit', preview]])
    const savedLinks = ['title', 'unit'].map((key) => ({ key,
      link: { resultPath: ['records', 0, key], evidenceAnchorId: anchor.anchor_id } }))
    const { rerender } = renderHook(({ describe }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument, attempt: running, active: true,
      marks: { describe, selected: null, onSelect: vi.fn(), savedLinks },
    }), { initialProps: { describe } })
    const mark = container.querySelector('.parsed-evidence-highlight')!
    expect(mark.classList.contains('preview')).toBe(true)
    expect(mark.getAttribute('aria-label')).toContain('not verified')
    await rerender({ describe: new Map([['title', verified], ['unit', { ...verified, name: 'unit' }]]) })
    expect(container.querySelector('.parsed-evidence-highlight')!.classList.contains('link')).toBe(true)
  })

  it('a focused Evidence survives a poll of the same Extraction and clears for another one', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const { container, containerRef, viewerRef } = viewerWithPage(anchor)
    const { result, rerender } = renderHook(({ attempt }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument, attempt,
      active: true,
    }), { initialProps: { attempt: running as Parameters<typeof usePublishedEvidence>[0]['attempt'] } })
    act(() => result.current(anchor))
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    await rerender({ attempt: { ...running } })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    await rerender({ attempt: { ...running, extractionId: 'x-2' } })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
  })

  it('keeps an off-page Evidence selection through a later read while its PDF page renders', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const firstAnchor = parsedDocument.evidence_index.anchors[0]
    if (firstAnchor.kind !== 'text') throw new Error('The off-page focus fixture requires a text Evidence anchor.')
    const secondAnchor = {
      ...firstAnchor,
      anchor_id: 'second-page-anchor',
      producer_observations: firstAnchor.producer_observations.map((occurrence) => ({
        ...occurrence, occurrence_id: 'second-page-occurrence', page_number: 2,
      })),
    }
    const source = {
      ...parsedDocument,
      evidence_index: { ...parsedDocument.evidence_index, anchors: [firstAnchor, secondAnchor] },
    }
    const container = document.createElement('div')
    container.innerHTML = '<div class="page" data-page-number="1"></div>'
    container.scrollTo = vi.fn()
    document.body.append(container)
    const listeners = new Set<() => void>()
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: {
      on: (_event: string, paint: () => void) => listeners.add(paint),
      off: (_event: string, paint: () => void) => listeners.delete(paint),
    } }
    const containerRef = { current: container }, viewerRef = { current: viewer as never }
    const evidenceLinks = [
      { resultPath: ['records', 0, 'title'], evidenceAnchorId: firstAnchor.anchor_id },
      { resultPath: ['records', 1, 'title'], evidenceAnchorId: secondAnchor.anchor_id },
    ]
    const marks = (selected: string | null) => ({ describe: new Map(), selected, onSelect: vi.fn(),
      savedLinks: evidenceLinks.map((link) => ({ key: JSON.stringify(link.resultPath), link })) })
    const { result, rerender } = renderHook(({ attempt, marks }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument: source, attempt, marks,
      active: true,
    }), { initialProps: { attempt: running as Parameters<typeof usePublishedEvidence>[0]['attempt'], marks: marks(null) } })

    act(() => result.current(secondAnchor))
    expect(viewer.scrollPageIntoView).toHaveBeenCalledExactlyOnceWith({ pageNumber: 2 })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)

    // The durable reader's next read of the same Extraction repaints its marks.
    await rerender({ attempt: { ...running }, marks: marks(null) })
    expect(viewer.scrollPageIntoView).toHaveBeenCalledExactlyOnceWith({ pageNumber: 2 })

    container.insertAdjacentHTML('beforeend', '<div class="page" data-page-number="2"></div>')
    act(() => listeners.forEach((paint) => paint()))
    const focused = container.querySelector('.page[data-page-number="2"] .parsed-evidence-focus')
    expect(focused?.getAttribute('data-occurrence-id')).toBe('second-page-occurrence')
    expect(container.querySelectorAll('.parsed-evidence-highlight')).toHaveLength(2)
    expect(viewer.scrollPageIntoView).toHaveBeenCalledTimes(1)
  })
})

describe('dimming in one-by-one', () => {
  it.each([
    ['segment', 4], ['cell', 4], ['input', 0], [undefined, 0],
  ] as const)('a %s link dims its page in %i rectangles that take no pointer hits', async (precision, rectangles) => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const dimLink: EvidenceLink = { resultPath: ['records', 0, 'title'], evidenceAnchorId: anchor.anchor_id, ...(precision ? { precision } : {}) }
    const { rerender } = renderHook(({ link }) => usePublishedEvidence({
      containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn() } as never,
      parsedDocument, attempt: null, active: true, dimLink: link,
    }), { initialProps: { link: dimLink as EvidenceLink | null } })
    const shades = container.querySelectorAll<HTMLElement>('.evidence-dim')
    expect(shades).toHaveLength(rectangles)
    shades.forEach((shade) => {
      expect(shade.style.pointerEvents).toBe('none')
      expect(shade.style.opacity).toBe('0.45')
    })
    await rerender({ link: null })
    expect(container.querySelectorAll('.evidence-dim')).toHaveLength(0)
  })

  it.each(['one anchor', 'two anchors', 'two pages'] as const)('leaves both linked places clear with %s', async mode => {
    const fixture = decodeParsedDocument(parsedFixture)
    const [anchor, ...others] = fixture.evidence_index.anchors
    if (anchor.kind !== 'text') throw new Error('test fixture requires text evidence')
    const first = anchor.producer_observations[0]
    const sameAnchor = mode === 'one anchor'
    const acrossPages = mode === 'two pages'
    const primaryId = sameAnchor ? anchor.anchor_id : 'a_p1_s0'
    const continuation = acrossPages ? 'p2_s0' : 'p1_s1'
    const continued = { ...first, occurrence_id: `${first.occurrence_id}_1`,
      page_number: acrossPages ? 2 : 1, bbox: { x0: 330, y0: 700, x1: 560, y1: 740 } }
    const secondAnchor = { ...anchor, anchor_id: 'a_' + continuation, producer_observations: [continued] }
    const pages = acrossPages ? [...fixture.pages, { ...fixture.pages[0]!, page_number: 2 }] : fixture.pages
    const anchors = [
      { ...anchor, anchor_id: primaryId, producer_observations: sameAnchor ? [first, continued] : [first] },
      ...(sameAnchor ? [] : [secondAnchor]), ...others,
    ]
    const parsedDocument = { ...fixture, pages, evidence_index: { anchors } }
    const location = sameAnchor ? undefined : { raw: 'title\ncontinued', textSpans: [
      { segment: 'p1_s0', start: 0, end: 5 },
      { segment: continuation, start: 0, end: 9 },
    ] }
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${first.page_number}"></div>`
    if (acrossPages) container.insertAdjacentHTML('beforeend', '<div class="page" data-page-number="2"></div>')
    document.body.append(container)
    const dimLink: EvidenceLink = { resultPath: ['records', 0, 'title'], evidenceAnchorId: primaryId, precision: 'segment', location }
    const key = 'title'
    const savedLinks = sourceEvidenceLinks(dimLink, new Set(anchors.map(each => each.anchor_id))).map(link => ({ key, link }))
    const describe = new Map([[key, { name: 'title', value: 'title continued', word: null, style: 'link' as const }]])
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn() } as never,
      parsedDocument, attempt: null, active: true,
      dimLink, marks: { describe, selected: key, savedLinks, onSelect: ignoreSelection },
    }))
    // In percent of the 612 x 792 pt page: each place grown by 24pt.
    const holes = [[12, 12, 124, 78], ...(acrossPages ? [] : [[306, 676, 584, 764]])]
      .map(([x0, y0, x1, y1]) => [x0! / 6.12, y0! / 7.92, x1! / 6.12, y1! / 7.92])
    const shades = [...container.querySelectorAll<HTMLElement>('.evidence-dim')].map((shade) => {
      const [left, top, width, height] = [shade.style.left, shade.style.top, shade.style.width, shade.style.height].map(Number.parseFloat)
      return [left!, top!, left! + width!, top! + height!]
    })
    const area = ([x0, y0, x1, y1]: number[]) => (x1! - x0!) * (y1! - y0!)
    const overlap = (a: number[], b: number[]) => Math.max(0, Math.min(a[2]!, b[2]!) - Math.max(a[0]!, b[0]!))
      * Math.max(0, Math.min(a[3]!, b[3]!) - Math.max(a[1]!, b[1]!))
    for (const shade of shades) for (const hole of holes) expect(overlap(shade, hole)).toBeCloseTo(0)
    // Shaded: the whole page but the two places, nothing twice.
    expect(shades.reduce((sum, shade) => sum + area(shade), 0)).toBeCloseTo(100 * 100 - holes.reduce((sum, hole) => sum + area(hole), 0))
    if (acrossPages) {
      expect(container.querySelector('[data-page-number="2"] .evidence-dim')).toBeNull()
      expect(container.querySelector('[data-page-number="2"] .parsed-evidence-highlight.selected')).not.toBeNull()
    }
  })
})

describe('marks select their values', () => {
  it('paints one button per occurrence, named by its values, current when selected; a click hands over every value of the passage and no record start', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const links: EvidenceLink[] = [
      { resultPath: ['records', 0, 'title'], evidenceAnchorId: anchor.anchor_id },
      { resultPath: ['records', 0, 'subtitle'], evidenceAnchorId: anchor.anchor_id },
    ]
    const onSelect = vi.fn()
    const describe = new Map([
      [JSON.stringify(['records', 0, 'title']), { name: 'title', value: 'Alpha', word: 'Approved', style: 'rule' as const }],
      [JSON.stringify(['records', 0, 'subtitle']), { name: 'subtitle', value: 'Beta', word: null, style: 'rule' as const }],
    ])
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn() } as never, parsedDocument,
      attempt: { extractionId: 'x' },
      active: true, marks: { describe, selected: JSON.stringify(['records', 0, 'subtitle']), onSelect,
        // A link in the same passage that no value describes has nothing to select.
        savedLinks: [{ key: 'found:0', link: { resultPath: ['records', 0], evidenceAnchorId: anchor.anchor_id } },
          ...links.map((link) => ({ key: JSON.stringify(link.resultPath), link }))] },
    }))
    const marks = container.querySelectorAll<HTMLButtonElement>('button.evidence-mark')
    expect(marks).toHaveLength(anchor.producer_observations.length)
    const mark = marks[0]!
    expect(mark.getAttribute('aria-label')).toBe('title: Alpha, matched by rule, Approved; subtitle: Beta, matched by rule')
    // No browser tooltip: the pointer gets the mark's name tag instead.
    expect(mark.title).toBe('')
    expect(mark.getAttribute('aria-current')).toBe('true')
    expect(mark.className).toMatch(/\brule\b/)
    expect(mark.className).toMatch(/\bselected\b/)
    expect(mark.className).not.toMatch(/\bdecided\b/)
    expect(mark.style.background).toBe('')
    mark.click()
    expect(onSelect).toHaveBeenCalledWith([JSON.stringify(['records', 0, 'title']), JSON.stringify(['records', 0, 'subtitle'])], mark)
  })

  it('names the values of the passage under the pointer, no undescribed link, and lights the marks of a value hovered in Results', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const key = JSON.stringify(['records', 0, 'title'])
    const hoverChannel = createSelectionChannel(), onHover = vi.spyOn(hoverChannel, 'hover')
    const marks = { describe: new Map([[key, { name: 'title', value: 'Alpha', word: null, style: 'link' as const }]]),
      selected: null, onSelect: vi.fn(),
      savedLinks: [{ key: 'found:0', link: { resultPath: ['records', 0], evidenceAnchorId: anchor.anchor_id } },
        { key, link: { resultPath: ['records', 0, 'title'], evidenceAnchorId: anchor.anchor_id } }] }
    const containerRef = { current: container }, viewerRef = { current: { scrollPageIntoView: vi.fn() } as never }, attempt = { extractionId: 'x' }
    renderHook(({ marks }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument, attempt, active: true, marks, hoverChannel,
    }), { initialProps: { marks } })
    const mark = container.querySelector<HTMLButtonElement>('button.evidence-mark')!
    expect(mark.className).not.toMatch(/\bhovered\b/)
    // A mark that scrolls in under a still pointer gets `mouseenter` and no `mousemove`: it lights and names nothing.
    onHover.mockClear()
    mark.dispatchEvent(new MouseEvent('mouseenter'))
    expect(onHover).not.toHaveBeenCalled()
    expect(container.querySelector('.evidence-mark-name')).toBeNull()
    // The pointer's own movement does, once per mark, with the field's name beside it.
    mark.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    mark.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    expect(onHover).toHaveBeenCalledTimes(1)
    expect(onHover).toHaveBeenLastCalledWith([key])
    expect(container.querySelectorAll('.evidence-mark-name')).toHaveLength(1)
    expect(container.querySelector('.evidence-mark-name')!.textContent).toBe('title')
    container.dispatchEvent(new MouseEvent('mouseleave'))
    expect(onHover).toHaveBeenLastCalledWith(null)
    expect(container.querySelector('.evidence-mark-name')).toBeNull()
    act(() => hoverChannel.hover([key]))
    expect(container.querySelector('button.evidence-mark')).toBe(mark)
    expect(mark.className).toMatch(/\bhovered\b/)
  })
})

describe('correction marks', () => {
  it.each([false, true])('describes shared model and correction Evidence (distinct readings: %s)', distinct => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const link: EvidenceLink = { resultPath: ['records', 0, 'site'], evidenceAnchorId: anchor.anchor_id }
    const edited = { name: 'site', value: 'Elmbrooke', word: 'Edited', style: 'link' as const }
    const extracted = distinct ? {...edited, name:'site (extracted)', value:'Elm', word:null} : edited
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn() } as never, parsedDocument,
      attempt: { extractionId: 'x' }, active: true, marks: { describe: new Map([['v', extracted], ['v#correction', edited]]), selected: 'v#["x"]',
        onSelect: vi.fn(), savedLinks: [{ key: 'v', link }, { key: 'v#correction', link, occurrenceIds: [anchor.producer_observations[0].occurrence_id] }] },
    }))
    const [mark, ...rest] = container.querySelectorAll<HTMLButtonElement>('button.evidence-mark')
    expect(rest).toHaveLength(0)
    expect(mark!.getAttribute('aria-label')).toBe(distinct ? 'site (extracted): Elm; site: Elmbrooke, Edited' : 'site: Elmbrooke, Edited')
    expect(mark!.getAttribute('aria-current')).toBe('true')
  })

  it('names two values that read alike in one passage, from two records, twice', async () => {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const harlow = { name: 'place', value: 'Harlow', word: null, style: 'link' as const }
    const link = (record: number): EvidenceLink => ({ resultPath: ['records', record, 'place'], evidenceAnchorId: anchor.anchor_id })
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn() } as never, parsedDocument,
      attempt: { extractionId: 'x' }, active: true, marks: { describe: new Map([['v', harlow], ['w', harlow]]), selected: null,
        onSelect: vi.fn(), savedLinks: [{ key: 'v', link: link(0) }, { key: 'w', link: link(1) }] },
    }))
    expect(container.querySelector('button.evidence-mark')!.getAttribute('aria-label')).toBe('place: Harlow; place: Harlow')
  })
})

describe('part marks', () => {
  it('a value\'s parts in one passage share its block mark in their field\'s colour, text layer or not', async () => {
    // The fixture's one passage, renamed as a segment's anchor and holding two values' quotes: one part's link has
    // grounding spans, the other an Article location; spans count code points.
    const block = '𝛼 Alpha Beta Gamma'
    const parsedDocument = decodeParsedDocument(JSON.parse(JSON.stringify(parsedFixture).replaceAll('"bundled-anchor"', '"a_s1"').replace('"Unit 7"', JSON.stringify(block))))
    const anchor = parsedDocument.evidence_index.anchors[0]!
    const occurrence = anchor.producer_observations[0]!, bbox = verifiedEvidenceBbox(parsedDocument, occurrence)!
    const page = parsedDocument.pages.find((each) => each.page_number === occurrence.page_number)!
    const spans = (start: number) => [{ segment: anchor.anchor_id.slice(2), start, end: start + 3 }]
    const part = (name: string, quote: object) => ({ key: `v#["${name}"]`, link: { resultPath: ['records', 0, 's', name],
      evidenceAnchorId: anchor.anchor_id, precision: 'segment', ...quote } as EvidenceLink })
    const parts = [part('a', { grounding: { textSpans: spans(2) } }),
      part('b', { location: { textSpans: spans([...block].length - 3), raw: 'mma' } })]
    const describe = new Map(parts.map(({ key }) => [key, { name: key, value: key, word: null, style: 'link' as const, color: '#e15759' }]))
    const render = (layer: string) => {
      const container = document.createElement('div')
      container.innerHTML = `<div class="page" data-page-number="${occurrence.page_number}">${layer}</div>`
      document.body.append(container)
      renderHook(() => usePublishedEvidence({
        containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn() } as never, parsedDocument,
        attempt: { extractionId: 'x' }, active: true, marks: { describe, selected: 'v', onSelect: vi.fn(), savedLinks: parts },
      }))
      return [...container.querySelectorAll<HTMLButtonElement>('button.evidence-mark')]
    }
    // A text layer in page points: the block's text in one span over its box; a range's rect spans its characters.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('textLayer') ? new DOMRect(0, 0, page.width_pt, page.height_pt)
        : new DOMRect(bbox.x0, bbox.y0, bbox.x1 - bbox.x0, bbox.y1 - bbox.y0)
    })
    let range = [0, 0]
    vi.spyOn(document, 'createRange').mockImplementation(() => ({
      setStart: (_: Node, at: number) => { range = [at, range[1]!] }, setEnd: (_: Node, at: number) => { range = [range[0]!, at] },
      getClientRects: () => [new DOMRect(bbox.x0 + range[0]!, bbox.y0, range[1]! - range[0]!, 10)],
    }) as unknown as Range)
    // No text layer (a scanned page) or one showing both quotes: one block mark naming both parts, selected with its
    // value.
    for (const layer of ['', `<div class="textLayer"><span>${block}</span></div>`]) {
      const [shared, ...rest] = render(layer)
      expect(rest).toHaveLength(0)
      expect(shared!.getAttribute('aria-label')).toBe('v#["a"]: v#["a"]; v#["b"]: v#["b"]')
      expect(shared!.getAttribute('aria-current')).toBe('true')
      expect(shared!.style.getPropertyValue('--color-ev')).toBe('#e15759')
      expect(parseFloat(shared!.style.left)).toBeCloseTo((bbox.x0 / page.width_pt) * 100)
      expect(parseFloat(shared!.style.width)).toBeCloseTo(((bbox.x1 - bbox.x0) / page.width_pt) * 100)
    }
  })
})

describe('mark precision, focus and navigation ownership', () => {
  function fixture(precision: EvidenceLink['precision'] = 'segment') {
    const parsedDocument = decodeParsedDocument(parsedFixture)
    const anchor = parsedDocument.evidence_index.anchors[0]
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0].page_number}"></div>`
    document.body.append(container)
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: { on: vi.fn(), off: vi.fn() } }
    const key = JSON.stringify(['records', 0, 'title'])
    const attempt = { extractionId: 'mark-run' }
    const marks = { describe: new Map([[key, { name: 'title', value: 'Alpha', word: null, style: 'link' as const }]]), selected: null as string | null, onSelect: vi.fn(),
      savedLinks: [{ key, link: { resultPath: ['records', 0, 'title'], evidenceAnchorId: anchor.anchor_id, precision } }] }
    const containerRef = { current: container }, viewerRef = { current: viewer as never }
    type Props = { attempt: typeof attempt; marks: typeof marks; active?: boolean; marksShown?: boolean }
    const hook = renderHook(({ attempt, marks, active = true, marksShown = true }: Props) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument, attempt, active, marks, marksShown,
    }), { initialProps: { attempt, marks } as Props })
    return { ...hook, attempt, marks, key, container, viewer, anchor }
  }
  it('draws no rectangle for page-only precision', async () => {
    const { container } = fixture('input')
    expect(container.querySelectorAll('.evidence-mark')).toHaveLength(0)
  })
  it('selecting a page-only link navigates to its page without drawing a focus rectangle', async () => {
    const { result, anchor, container, viewer } = fixture('input')
    act(() => result.current(anchor, { resultPath: ['x'], evidenceAnchorId: anchor.anchor_id, precision: 'input' }))
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
    expect(viewer.scrollPageIntoView).toHaveBeenCalledExactlyOnceWith({ pageNumber: anchor.producer_observations[0].page_number })
  })
  it('keeps the focused mark through a poll of the same Extraction', async () => {
    const { container, rerender, attempt, marks } = fixture()
    const mark = container.querySelector<HTMLButtonElement>('button.evidence-mark')!
    mark.focus()
    await rerender({ attempt: { ...attempt }, marks })
    expect(document.activeElement).toBe(container.querySelector('button.evidence-mark'))
  })
  it('clears the focus when the selection closes, and keeps one painted with nothing selected', async () => {
    const { result, rerender, attempt, marks, key, container, anchor } = fixture()
    act(() => result.current(anchor))
    await rerender({ attempt, marks: { ...marks } })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    await rerender({ attempt, marks: { ...marks, selected: key } })
    await rerender({ attempt, marks: { ...marks, selected: null } })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
    expect(container.querySelectorAll('.evidence-mark')).toHaveLength(anchor.producer_observations.length)
  })
  it('draws one occurrence outline when location and selection coincide, without page flags or a hidden focus', async () => {
    const { result, rerender, attempt, marks, key, container, anchor } = fixture()
    act(() => result.current(anchor))
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    expect(container.querySelectorAll('[data-occurrence-id]')).toHaveLength(1)
    await rerender({ attempt, marks: { ...marks, selected: key } })
    expect(container.querySelectorAll('.evidence-mark.selected')).toHaveLength(1)
    expect(container.querySelectorAll('.parsed-evidence-focus, .holds-selected-mark')).toHaveLength(0)
    expect(container.querySelectorAll('[data-occurrence-id]')).toHaveLength(1)
    await rerender({ attempt, marks: { ...marks, selected: key }, active: false })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    expect(container.querySelectorAll('[data-occurrence-id]')).toHaveLength(1)
  })
  it('keeps the selected value\'s outline while the rail is collapsed; only the marks go', async () => {
    const { result, rerender, attempt, marks, key, container, anchor, viewer } = fixture()
    const selected = { ...marks, selected: key }
    await rerender({ attempt, marks: selected })
    act(() => result.current(anchor))
    viewer.scrollPageIntoView.mockClear()
    await rerender({ attempt, marks: selected, active: false })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(1)
    expect(container.querySelectorAll('.evidence-mark')).toHaveLength(0)
    await rerender({ attempt, marks: selected })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
    expect(container.querySelectorAll('.evidence-mark')).toHaveLength(anchor.producer_observations.length)
    expect(viewer.scrollPageIntoView).not.toHaveBeenCalled()
  })
  it('keeps located Evidence decorative when its unselected saved mark is switched off', async () => {
    const { result, rerender, anchor, container, marks, attempt } = fixture()
    act(() => result.current(anchor))
    expect(container.querySelector('.parsed-evidence-focus')?.tagName).toBe('BUTTON')
    await rerender({ attempt, marks, marksShown: false })
    const focus = container.querySelector<HTMLElement>('.parsed-evidence-focus')!
    expect(focus.tagName).toBe('DIV')
    expect(focus.tabIndex).toBe(-1)
    expect(focus.style.pointerEvents).toBe('none')
    focus.click()
    expect(marks.onSelect).not.toHaveBeenCalled()
    await rerender({ attempt, marks, marksShown: true })
    expect(container.querySelector('.parsed-evidence-focus')?.tagName).toBe('BUTTON')
  })
  it('does not navigate the PDF when marks repaint after selecting a value', async () => {
    const { rerender, attempt, marks, key, viewer } = fixture()
    viewer.scrollPageIntoView.mockClear()
    await rerender({ attempt, marks: { ...marks, selected: key } })
    expect(viewer.scrollPageIntoView).not.toHaveBeenCalled()
  })
  it('clears an earlier passage outline when another Evidence mark selects its result, without navigating', async () => {
    const { result, rerender, attempt, marks, key, container, anchor, viewer } = fixture()
    act(() => result.current(anchor))
    await rerender({ attempt, marks: { ...marks, selected: key } })
    expect(container.querySelectorAll('.evidence-mark.selected')).toHaveLength(1)
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
    viewer.scrollPageIntoView.mockClear()
    await rerender({ attempt, marks: { ...marks, selected: 'other', savedLinks: [
      ...marks.savedLinks, { key: 'other', link: { ...marks.savedLinks[0]!.link, evidenceAnchorId: 'other-anchor' } },
    ] } })
    expect(container.querySelectorAll('.parsed-evidence-focus')).toHaveLength(0)
    expect(viewer.scrollPageIntoView).not.toHaveBeenCalled()
  })
})

describe('value marks', () => {
  const parsedDocument = decodeParsedDocument(parsedFixture)
  const anchor = parsedDocument.evidence_index.anchors[0]!
  const bbox = verifiedEvidenceBbox(parsedDocument, anchor.producer_observations[0]!)!
  const inside = { x0: bbox.x0 + 2, y0: bbox.y0 + 1, x1: bbox.x0 + 20, y1: bbox.y0 + 8 }
  const key = JSON.stringify(['records', 0, 'title'])
  function paint(valueBoxes: EvidenceLink['valueBoxes'], precision: EvidenceLink['precision'] = 'segment', selected: string | null = key) {
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${anchor.producer_observations[0]!.page_number}"></div>`
    document.body.append(container)
    const listeners = new Map<string, () => void>()
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: { on: (event: string, paint: () => void) => listeners.set(event, paint), off: (event: string) => listeners.delete(event) } }
    const marks: RailMarks = { describe: new Map<string, MarkInfo>([[key, { name: 'title', value: 'Alpha', word: null, style: 'link' }]]), selected, onSelect: vi.fn(),
      savedLinks: [{ key, link: { resultPath: ['records', 0, 'title'], evidenceAnchorId: anchor.anchor_id, precision, valueBoxes } }] }
    // jsdom lays nothing out: the document is given a height, so the overview has one to place its ticks in.
    const overview = document.createElement('div')
    Object.defineProperty(container, 'scrollHeight', { value: 1000 })
    // One ref object for the hook's life, as the workspace's are: a new one would rightly drop the marks.
    const containerRef = { current: container }, viewerRef = { current: viewer as never }, overviewRef = { current: overview }
    const hoverChannel = createSelectionChannel()
    const hook = renderHook((props: { marks: RailMarks; active?: boolean }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument, attempt: { extractionId: 'run' }, active: props.active ?? true, marks: props.marks, overviewRef, hoverChannel,
    }), { initialProps: { marks } as { marks: RailMarks; active?: boolean } })
    return { ...hook, marks, container, listeners, overview, hoverChannel, values: () => container.querySelectorAll<HTMLElement>('.parsed-evidence-value') }
  }

  it('draws one inert element per box for the selected value, beside its block mark, and repaints on a page render', async () => {
    const second = { ...inside, y0: bbox.y0 + 9, y1: bbox.y0 + 16 }
    const { container, values, listeners } = paint([inside, second])
    expect(values()).toHaveLength(2)
    expect(container.querySelectorAll('button.evidence-mark.valued').length).toBeGreaterThan(0)
    values().forEach((mark) => {
      expect(mark!.classList.contains('selected')).toBe(true)
      expect(mark.tagName).toBe('DIV')
      expect(mark.getAttribute('aria-hidden')).toBe('true')
    })
    expect(container.querySelectorAll('button.evidence-mark')).toHaveLength(anchor.producer_observations.length)
    container.querySelector('.page')!.querySelectorAll('.parsed-evidence-value').forEach((mark) => mark.remove())
    act(() => listeners.get('pagerendered')!())
    expect(values()).toHaveLength(2)
  })

  it('draws an unselected value too, quieter, and lights it with its hovered value', async () => {
    const { hoverChannel, values, container } = paint([inside], 'segment', null)
    expect(values()).toHaveLength(1)
    expect(values()[0]!.classList.contains('selected')).toBe(false)
    act(() => hoverChannel.hover([key]))
    expect(values()[0]!.classList.contains('hovered')).toBe(true)
    expect(container.querySelector('.evidence-mark.valued')).not.toBeNull()
  })

  it('picks its one value in Results on a click, lights only that value, and stays the same element as it repaints', async () => {
    const { rerender, marks, values, hoverChannel } = paint([inside], 'segment', null)
    const onHover = vi.spyOn(hoverChannel, 'hover'), hoverable = marks
    await rerender({ marks: hoverable })
    const mark = values()[0]!
    expect(mark.style.pointerEvents).toBe('auto')
    expect(mark.title).toBe('')
    mark.click()
    expect(marks.onSelect).toHaveBeenCalledWith([key], mark)
    mark.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    expect(onHover).toHaveBeenLastCalledWith([key])
    expect(mark.parentElement!.querySelector('.evidence-mark-name')!.textContent).toBe('title')
    // Picking the value takes its name tag away: Results now shows it.
    mark.click()
    expect(mark.parentElement!.querySelector('.evidence-mark-name')).toBeNull()
    act(() => hoverChannel.hover([key]))
    expect(values()[0]).toBe(mark)
    // A value the rail does not name has nothing to pick.
    await rerender({ marks: { ...hoverable, describe: new Map() } })
    expect(values()[0]!.style.pointerEvents).toBe('none')
    expect(values()[0]!.title).toBe('')
  })

  it('carries its own link and decision state, and leaves its block without an underline', async () => {
    const { rerender, marks, values, container } = paint([inside], 'segment', null)
    expect([...values()[0]!.classList]).toContain('link')
    await rerender({ marks: { ...marks, describe: new Map([[key, { ...marks.describe.get(key)!, style: 'doubtful', word: 'Approved' }]]) } })
    expect([...values()[0]!.classList]).toEqual(expect.arrayContaining(['doubtful', 'decided']))
    const block = container.querySelector<HTMLElement>('button.evidence-mark')!
    expect(block.classList.contains('valued')).toBe(true)
    expect(block.getAttribute('aria-label')).toBe('title: Alpha, not an exact match, Approved')
  })

  it('keeps the block underline for a value with no mark of its own, and gives a block of several fields a neutral colour', async () => {
    const { rerender, marks, values, container } = paint([inside], 'segment', null)
    const other = JSON.stringify(['records', 0, 'subtitle'])
    await rerender({ marks: { ...marks,
      describe: new Map([[key, { ...marks.describe.get(key)!, color: '#e15759' }], [other, { name: 'subtitle', value: 'Beta', word: null, style: 'rule', color: '#59a14f' }]]),
      savedLinks: [...marks.savedLinks!, { key: other, link: { resultPath: ['records', 0, 'subtitle'], evidenceAnchorId: anchor.anchor_id, precision: 'segment' } }] } })
    const block = container.querySelector<HTMLElement>('button.evidence-mark')!
    expect(block.classList.contains('valued')).toBe(false)
    expect(block.classList.contains('rule')).toBe(true)
    expect(block.style.getPropertyValue('--color-ev')).toBe('var(--color-ink-faint)')
    expect(values()[0]!.style.getPropertyValue('--color-ev')).toBe('#e15759')
  })

  it('ticks each block mark in the overview, the selected one marked, and clears them when the rail goes inactive', async () => {
    const { rerender, marks, overview, container } = paint([inside])
    const blocks = container.querySelectorAll('.parsed-evidence-highlight').length
    expect(overview.querySelectorAll('.evidence-tick')).toHaveLength(blocks)
    expect(overview.querySelectorAll('.evidence-tick.selected').length).toBeGreaterThan(0)
    await rerender({ marks: { ...marks, selected: null } })
    expect(overview.querySelectorAll('.evidence-tick.selected')).toHaveLength(0)
    await rerender({ marks, active: false })
    expect(overview.children).toHaveLength(0)
  })

  it('draws nothing for page-only precision, or when a box lies outside its anchor, keeping valid boxes on partial placement', async () => {
    expect(paint([inside], 'input').values()).toHaveLength(0)
    expect(paint(undefined).container.querySelector('.evidence-mark.valued')).toBeNull()
    expect(paint([inside, { ...inside, x1: bbox.x1 + 3 }]).values()).toHaveLength(1)
    expect(paint([{ ...inside, y0: bbox.y0 - 3 }]).values()).toHaveLength(0)
    // A box within 2pt of the anchor's edge still counts.
    expect(paint([{ ...inside, x1: bbox.x1 + 2 }]).values()).toHaveLength(1)
  })

  it('requires value boxes to match the anchor page and distinguishes current vs sibling occurrences', async () => {
    const textAnchor = parsedDocument.evidence_index.anchors.find((each) => each.kind === 'text')!
    const secondAnchor = {
      ...textAnchor,
      anchor_id: 'a_p2_s0',
      producer_observations: textAnchor.producer_observations.map((occ) => ({
        ...occ,
        occurrence_id: 'occ-page-2',
        page_number: 2,
      })),
    }
    const multiPageDoc = {
      ...parsedDocument,
      evidence_index: { anchors: [{ ...textAnchor, anchor_id: 'a_p1_s0' }, secondAnchor] },
    }
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="1"></div><div class="page" data-page-number="2"></div>`
    document.body.append(container)
    const overview = document.createElement('div')
    Object.defineProperty(container, 'scrollHeight', { value: 1000 })
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: { on: vi.fn(), off: vi.fn() } }
    const marks: RailMarks = {
      describe: new Map([[key, { name: 'title', value: 'Alpha', word: null, style: 'link' }]]),
      selected: key,
      onSelect: vi.fn(),
      savedLinks: [
        { key, link: { resultPath: ['records', 0, 'title'], evidenceAnchorId: 'a_p1_s0', precision: 'segment', valueBoxes: [inside] } },
        { key, link: { resultPath: ['records', 0, 'title'], evidenceAnchorId: 'a_p2_s0', precision: 'segment', valueBoxes: [inside] } },
      ],
      occurrences: [
        { key, index: 0, total: 2, anchorId: 'a_p1_s0', occurrenceId: anchor.producer_observations[0]!.occurrence_id },
        { key, index: 1, total: 2, anchorId: 'a_p2_s0', occurrenceId: 'occ-page-2' },
      ],
      currentOccurrence: 0,
    }
    const { rerender } = renderHook(({ marks }) => usePublishedEvidence({
      containerRef: { current: container }, viewer: viewer as never, parsedDocument: multiPageDoc,
      attempt: { extractionId: 'run' }, active: true, marks, overviewRef: { current: overview },
    }), { initialProps: { marks } })

    const blocks = [...container.querySelectorAll<HTMLButtonElement>('button.evidence-mark')]
    expect(blocks).toHaveLength(2)
    expect(blocks[0]!.classList.contains('selected')).toBe(true)
    expect(blocks[0]!.classList.contains('current')).toBe(true)
    expect(blocks[0]!.getAttribute('aria-current')).toBe('true')
    expect(blocks[0]!.getAttribute('aria-label')).toBe('title: Alpha, occurrence 1 of 2')
    expect(blocks[1]!.classList.contains('selected')).toBe(true)
    expect(blocks[1]!.classList.contains('current')).toBe(false)
    expect(blocks[1]!.getAttribute('aria-current')).toBeNull()
    expect(blocks[1]!.getAttribute('aria-label')).toBe('title: Alpha, occurrence 2 of 2')

    const ticks = [...overview.querySelectorAll<HTMLElement>('.evidence-tick')]
    expect(ticks).toHaveLength(2)
    expect(ticks[0]!.classList.contains('selected')).toBe(true)
    expect(ticks[0]!.classList.contains('current')).toBe(true)
    expect(ticks[1]!.classList.contains('selected')).toBe(true)
    expect(ticks[1]!.classList.contains('current')).toBe(false)

    // Value marks placed on both page 1 and page 2 independently.
    const valueMarks = [...container.querySelectorAll<HTMLElement>('.parsed-evidence-value')]
    expect(valueMarks.map((el) => el.dataset.occurrenceId)).toEqual([
      anchor.producer_observations[0]!.occurrence_id,
      'occ-page-2',
    ])

    await rerender({ marks: { ...marks, currentOccurrence: 1 } })
    const updated = [...container.querySelectorAll<HTMLButtonElement>('button.evidence-mark')]
    expect(updated[0]!.classList.contains('current')).toBe(false)
    expect(updated[0]!.getAttribute('aria-current')).toBeNull()
    expect(updated[1]!.classList.contains('current')).toBe(true)
    expect(updated[1]!.getAttribute('aria-current')).toBe('true')
  })

  it('keeps the value mark, unselected, when the selection changes; removes it when the rail goes inactive or the hook unmounts', async () => {
    const { rerender, marks, values, unmount, container } = paint([inside])
    await rerender({ marks: { ...marks, selected: 'other' } })
    expect(values()).toHaveLength(1)
    expect(values()[0]!.classList.contains('selected')).toBe(false)
    await rerender({ marks })
    expect(values()).toHaveLength(1)
    expect(values()[0]!.classList.contains('selected')).toBe(true)
    await rerender({ marks, active: false })
    expect(values()).toHaveLength(0)
    await rerender({ marks })
    unmount()
    expect(container.querySelectorAll('.parsed-evidence-value')).toHaveLength(0)
  })

  it('scrolls to the value mark when the rail navigates to its link, and to the block otherwise', async () => {
    const { result, marks, values, container } = paint([inside])
    container.scrollTo = vi.fn()
    layOutOccurrence(container, parsedDocument, new DOMRect(10, 3000, 100, 40))
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('parsed-evidence-value') ? new DOMRect(10, 900, 20, 10)
        : this.classList.contains('parsed-evidence-focus') ? new DOMRect(10, 3000, 100, 40) : new DOMRect(0, 0, 500, 600)
    })
    act(() => result.current(anchor, marks.savedLinks![0]!.link))
    expect(values()).toHaveLength(1)
    expect(container.scrollTo).toHaveBeenCalledTimes(1)
    const valueTop = (vi.mocked(container.scrollTo).mock.calls[0]![0] as ScrollToOptions).top
    vi.mocked(container.scrollTo).mockClear()
    act(() => result.current(anchor))
    expect((vi.mocked(container.scrollTo).mock.calls[0]![0] as ScrollToOptions).top).not.toBe(valueTop)
    rect.mockRestore()
  })

  it('distinguishes and navigates two PDF value marks inside the same Article block', async () => {
    const textAnchor = parsedDocument.evidence_index.anchors.find((each) => each.kind === 'text')!
    const blockAnchor = { ...textAnchor, anchor_id: 'a_p1_s1' }
    const doc = { ...parsedDocument, evidence_index: { anchors: [blockAnchor] } }
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${blockAnchor.producer_observations[0]!.page_number}"></div>`
    container.scrollTo = vi.fn()
    document.body.append(container)
    const viewer = { scrollPageIntoView: vi.fn(), eventBus: { on: vi.fn(), off: vi.fn() } }
    const box1 = { x0: bbox.x0 + 2, y0: bbox.y0 + 1, x1: bbox.x0 + 20, y1: bbox.y0 + 8 }
    const box2 = { x0: bbox.x0 + 30, y0: bbox.y0 + 1, x1: bbox.x0 + 50, y1: bbox.y0 + 8 }
    const span1 = { segment: 'p1_s1', start: 0, end: 5 }
    const span2 = { segment: 'p1_s1', start: 10, end: 15 }
    const link: EvidenceLink = {
      resultPath: ['records', 0, 'title'],
      evidenceAnchorId: 'a_p1_s1',
      precision: 'segment',
      location: { textSpans: [span1], alternatives: [[span2]], raw: 'Alpha' },
      valueBoxes: [box1],
      alternativeBoxes: [{ segment: 'p1_s1', occurrence: 1, spans: [span2], boxes: [box2] }],
    }
    const onSelect = vi.fn()
    const marks: RailMarks = {
      describe: new Map([[key, { name: 'title', value: 'Alpha', word: null, style: 'link' }]]),
      selected: key,
      onSelect,
      savedLinks: [{ key, link }],
      occurrences: [
        { key, index: 0, total: 2, anchorId: 'a_p1_s1', occurrenceId: blockAnchor.producer_observations[0]!.occurrence_id, spans: [span1] },
        { key, index: 1, total: 2, anchorId: 'a_p1_s1', occurrenceId: blockAnchor.producer_observations[0]!.occurrence_id, spans: [span2] },
      ],
      currentOccurrence: 0,
    }
    const containerRef = { current: container }, viewerRef = { current: viewer as never }
    const { result, rerender } = renderHook(({ marks }) => usePublishedEvidence({
      containerRef, viewer: viewerRef.current, parsedDocument: doc,
      attempt: { extractionId: 'run' }, active: true, marks,
    }), { initialProps: { marks } })

    const valueMarks = [...container.querySelectorAll<HTMLElement>('.parsed-evidence-value')]
    expect(valueMarks).toHaveLength(2)
    expect(valueMarks[0]!.dataset.valueAnchorId).toBe('a_p1_s1')
    expect(valueMarks[0]!.dataset.textSpans).toBe(JSON.stringify(['p1_s1:0:5']))
    expect(valueMarks[0]!.classList.contains('selected')).toBe(true)
    expect(valueMarks[0]!.classList.contains('current')).toBe(true)
    expect(valueMarks[1]!.dataset.valueAnchorId).toBe('a_p1_s1')
    expect(valueMarks[1]!.dataset.textSpans).toBe(JSON.stringify(['p1_s1:10:15']))
    expect(valueMarks[1]!.classList.contains('selected')).toBe(true)
    expect(valueMarks[1]!.classList.contains('current')).toBe(false)

    // Clicking the 2nd value mark passes it with its textSpans so Results selects 2 of 2.
    valueMarks[1]!.click()
    expect(onSelect).toHaveBeenCalledWith([key], valueMarks[1])

    // Navigating via locate() with targetSpans for occurrence 2 scrolls to valueMarks[1], not valueMarks[0].
    layOutOccurrence(container, doc, new DOMRect(10, 3000, 100, 40))
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === valueMarks[0]) return new DOMRect(10, 800, 20, 10)
      if (this === valueMarks[1]) return new DOMRect(10, 1600, 20, 10)
      return new DOMRect(0, 0, 500, 600)
    })
    act(() => result.current(blockAnchor, { ...link, targetSpans: [span2] } as EvidenceLink))
    expect(container.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1305 }))
    rectSpy.mockRestore()

    await rerender({ marks: { ...marks, currentOccurrence: 1 } })
    const updatedValues = [...container.querySelectorAll<HTMLElement>('.parsed-evidence-value')]
    expect(updatedValues[0]).toBe(valueMarks[0])
    expect(updatedValues[0]!.classList.contains('current')).toBe(false)
    expect(updatedValues[1]!.classList.contains('current')).toBe(true)
  })

  it('draws same-segment table-cell alternativeBoxes on sibling cell marks', async () => {
    const cellBox1 = { x0: 10, y0: 10, x1: 40, y1: 20 }
    const cellBox2 = { x0: 10, y0: 40, x1: 40, y1: 50 }
    const doc = {
      ...parsedDocument,
      evidence_index: {
        anchors: [
          {
            kind: 'table_cell', anchor_id: 'a_p1_s1_r0_c0', content_sha256: parsedDocument.document.content_sha256,
            preprocess_id: parsedDocument.preprocessing.preprocess_id, logical_table_id: 't_p1_s1', cell_id: 'r0_c0',
            canonical_row: 0, canonical_column: 0,
            producer_observations: [{ occurrence_id: 'occ-r0', page_number: 1, producer_ref: null, row_offset: 0, column_offset: 0, row_span: 1, column_span: 1, bbox: { x0: 8, y0: 8, x1: 50, y1: 25 } }],
          },
          {
            kind: 'table_cell', anchor_id: 'a_p1_s1_r1_c0', content_sha256: parsedDocument.document.content_sha256,
            preprocess_id: parsedDocument.preprocessing.preprocess_id, logical_table_id: 't_p1_s1', cell_id: 'r1_c0',
            canonical_row: 1, canonical_column: 0,
            producer_observations: [{ occurrence_id: 'occ-r1', page_number: 1, producer_ref: null, row_offset: 1, column_offset: 0, row_span: 1, column_span: 1, bbox: { x0: 8, y0: 38, x1: 50, y1: 55 } }],
          },
        ],
      },
    } as unknown as ReturnType<typeof decodeParsedDocument>
    const container = document.createElement('div')
    container.innerHTML = '<div class="page" data-page-number="1"></div>'
    document.body.append(container)
    const link: EvidenceLink = {
      resultPath: ['records', 0, 'place'],
      evidenceAnchorId: 'a_p1_s1_r0_c0',
      precision: 'cell',
      valueBoxes: [cellBox1],
      alternativeBoxes: [{ segment: 'p1_s1', cell: 'r1_c0', occurrence: 1, boxes: [cellBox2] }],
    }
    const savedLinks = sourceEvidenceLinks(link, new Set(['a_p1_s1_r0_c0', 'a_p1_s1_r1_c0'])).map(each => ({ key, link: each }))
    renderHook(() => usePublishedEvidence({
      containerRef: { current: container }, viewer: { scrollPageIntoView: vi.fn(), eventBus: { on: vi.fn(), off: vi.fn() } } as never,
      parsedDocument: doc, attempt: { extractionId: 'run' }, active: true,
      marks: {
        describe: new Map([[key, { name: 'place', value: 'Paris', word: null, style: 'link' }]]),
        selected: key,
        onSelect: vi.fn(),
        savedLinks,
        occurrences: [
          { key, index: 0, total: 2, anchorId: 'a_p1_s1_r0_c0', occurrenceId: 'occ-r0' },
          { key, index: 1, total: 2, anchorId: 'a_p1_s1_r1_c0', occurrenceId: 'occ-r1' },
        ],
        currentOccurrence: 0,
      },
    }))
    const valueMarks = [...container.querySelectorAll<HTMLElement>('.parsed-evidence-value')]
    expect(valueMarks.map(el => [el.dataset.valueAnchorId, el.classList.contains('current')])).toEqual([
      ['a_p1_s1_r0_c0', true],
      ['a_p1_s1_r1_c0', false],
    ])
  })

  it.each([
    {
      name: 'occ 0 has 1 box, occ 1 has 2 boxes',
      valueBoxes: [
        { x0: bbox.x0 + 2, y0: bbox.y0 + 1, x1: bbox.x0 + 20, y1: bbox.y0 + 8 },
      ],
      altBoxes: [
        { x0: bbox.x0 + 22, y0: bbox.y0 + 1, x1: bbox.x0 + 40, y1: bbox.y0 + 8 },
        { x0: bbox.x0 + 2, y0: bbox.y0 + 10, x1: bbox.x0 + 20, y1: bbox.y0 + 17 },
      ],
      expectedSpans: [['p1_s1:0:5'], ['p1_s1:10:15'], ['p1_s1:10:15']],
      expectedCurrentOnOcc0: [true, false, false],
      expectedCurrentOnOcc1: [false, true, true],
    },
    {
      name: 'occ 0 has 0 boxes (unplaceable), occ 1 has 1 box',
      valueBoxes: undefined,
      altBoxes: [
        { x0: bbox.x0 + 22, y0: bbox.y0 + 1, x1: bbox.x0 + 40, y1: bbox.y0 + 8 },
      ],
      expectedSpans: [['p1_s1:10:15']],
      expectedCurrentOnOcc0: [false],
      expectedCurrentOnOcc1: [true],
    },
    {
      name: 'occ 0 has 3 boxes, occ 1 has 1 box',
      valueBoxes: [
        { x0: bbox.x0 + 2, y0: bbox.y0 + 1, x1: bbox.x0 + 20, y1: bbox.y0 + 5 },
        { x0: bbox.x0 + 2, y0: bbox.y0 + 6, x1: bbox.x0 + 20, y1: bbox.y0 + 10 },
        { x0: bbox.x0 + 2, y0: bbox.y0 + 11, x1: bbox.x0 + 20, y1: bbox.y0 + 15 },
      ],
      altBoxes: [
        { x0: bbox.x0 + 30, y0: bbox.y0 + 11, x1: bbox.x0 + 50, y1: bbox.y0 + 15 },
      ],
      expectedSpans: [['p1_s1:0:5'], ['p1_s1:0:5'], ['p1_s1:0:5'], ['p1_s1:10:15']],
      expectedCurrentOnOcc0: [true, true, true, false],
      expectedCurrentOnOcc1: [false, false, false, true],
    },
  ])('preserves exact per-occurrence box ownership when $name', async ({
    valueBoxes,
    altBoxes,
    expectedSpans,
    expectedCurrentOnOcc0,
    expectedCurrentOnOcc1,
  }) => {
    const textAnchor = parsedDocument.evidence_index.anchors.find((each) => each.kind === 'text')!
    const blockAnchor = { ...textAnchor, anchor_id: 'a_p1_s1' }
    const doc = { ...parsedDocument, evidence_index: { anchors: [blockAnchor] } }
    const container = document.createElement('div')
    container.innerHTML = `<div class="page" data-page-number="${blockAnchor.producer_observations[0]!.page_number}"></div>`
    document.body.append(container)
    const span1 = { segment: 'p1_s1', start: 0, end: 5 }
    const span2 = { segment: 'p1_s1', start: 10, end: 15 }
    const link: EvidenceLink = {
      resultPath: ['records', 0, 'title'],
      evidenceAnchorId: 'a_p1_s1',
      precision: 'segment',
      location: { textSpans: [span1], alternatives: [[span2]], raw: 'Alpha' },
      ...(valueBoxes ? { valueBoxes } : {}),
      alternativeBoxes: [{ segment: 'p1_s1', occurrence: 1, spans: [span2], boxes: altBoxes }],
    }
    const savedLinks = sourceEvidenceLinks(link, new Set(['a_p1_s1'])).map(each => ({ key, link: each }))
    const baseMarks: RailMarks = {
      describe: new Map([[key, { name: 'title', value: 'Alpha', word: null, style: 'link' }]]),
      selected: key,
      onSelect: vi.fn(),
      savedLinks,
      occurrences: [
        { key, index: 0, total: 2, anchorId: 'a_p1_s1', occurrenceId: blockAnchor.producer_observations[0]!.occurrence_id, spans: [span1] },
        { key, index: 1, total: 2, anchorId: 'a_p1_s1', occurrenceId: blockAnchor.producer_observations[0]!.occurrence_id, spans: [span2] },
      ],
      currentOccurrence: 0,
    }
    const { rerender } = renderHook(({ marks }) => usePublishedEvidence({
      containerRef: { current: container },
      viewer: { scrollPageIntoView: vi.fn(), eventBus: { on: vi.fn(), off: vi.fn() } } as never,
      parsedDocument: doc,
      attempt: { extractionId: 'run' },
      active: true,
      marks,
    }), { initialProps: { marks: baseMarks } })

    const readMarks = () => [...container.querySelectorAll<HTMLElement>('.parsed-evidence-value')]
    expect(readMarks().map(el => JSON.parse(el.dataset.textSpans!))).toEqual(expectedSpans)
    expect(readMarks().map(el => el.classList.contains('current'))).toEqual(expectedCurrentOnOcc0)

    await rerender({ marks: { ...baseMarks, currentOccurrence: 1 } })
    expect(readMarks().map(el => el.classList.contains('current'))).toEqual(expectedCurrentOnOcc1)
  })
})
