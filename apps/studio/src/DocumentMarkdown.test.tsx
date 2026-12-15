// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ParsedDocument } from 'extraction/parsed-document'
import type { EvidenceLink } from 'extraction/durable-types'
import DocumentMarkdown from './DocumentMarkdown'
import { useLayoutEffect, useState, type ComponentProps } from 'react'
import { createSelectionChannel, type SelectionChannel } from './selectionChannel'
import type { RailMarkState, MarkInfo } from './useEvidenceOverlays'
import { sourceEvidenceLinks } from './evidenceNavigation'

afterEach(cleanup)

const markdown = '# Unit 7\n\nCafé wall: NE–SW aligned.'
const bytes = (text: string) => new TextEncoder().encode(text).length
const start = bytes('# Unit 7\n\nCafé wall: ')
const document = { evidence_index: { anchors: [{ kind: 'text', anchor_id: 'a1', markdown_span: { start, end: start + bytes('NE–SW') } }] } } as unknown as ParsedDocument
const key = JSON.stringify(['records', 0, 'orientation'])
const describe_ = new Map([[key, { name: 'orientation', value: 'NE–SW', word: null, style: 'link' as const, anchorId: 'a1' }]])

const ignoreSelection = () => {}
// All passages in this fixture share a1. Publish real saved links rather than making descriptions own geometry.
function TestMarkdown({ marks, channel, dim = null, ...props }: Pick<ComponentProps<typeof DocumentMarkdown>, 'markdown' | 'document' | 'marksShown' | 'active' | 'overviewRef'> & {
  marks: (Omit<RailMarkState, 'savedLinks'> & { savedLinks?: RailMarkState['savedLinks']; onSelect: (keys: string[], element: HTMLElement) => void }) | null
  channel?: SelectionChannel
  /** One-by-one's followed link, as Results publishes it. */
  dim?: EvidenceLink | null
}) {
  const [ownChannel] = useState(createSelectionChannel)
  const selection = channel ?? ownChannel
  useLayoutEffect(() => {
    selection.publish({ dim, marks: marks && { ...marks, extractionId: 'markdown', savedLinks: marks.savedLinks
      ?? [...marks.describe.keys()].map(key => ({ key, link: { resultPath: ['field'], evidenceAnchorId: 'a1' } })) } })
  }, [selection, marks, dim])
  return <DocumentMarkdown {...props} selection={selection} extractionId="markdown" onSelect={marks?.onSelect ?? ignoreSelection} />
}

describe('the Markdown view', () => {
  const ocrTable = (text: string) => {
    const prefix = 'Inventory 𝔸\n\n'
    const markdown = prefix + text + '\n\nNotes.'
    const markdown_span = { start: bytes(prefix), end: bytes(prefix + text) }
    const block_id = 'b_p1_s1'
    const document = {
      content_stream: [{ kind: 'text', parser: 'kei-exp', block_id, markdown_span, text }],
      diagnostics: [{ code: 'table_cell_evidence_unsupported', detail: block_id }],
      evidence_index: { anchors: [{ kind: 'text', block_id, anchor_id: 'a_p1_s1', markdown_span }] },
    } as unknown as ParsedDocument
    return { markdown, document }
  }

  it('displays the cells of each Surya row together and keeps the original bytes for evidence', () => {
    const text = '\n\nObject\t\nYear\t\n\n\n\nCafé 𝔸\t\n\ufeff1924\t\n\n\n\nCoin\t\n1931'
    const source = ocrTable(text)
    const start = Array.from(text).length - 4
    const link: EvidenceLink = {
      evidenceAnchorId: 'a_p1_s1', resultPath: ['year'], precision: 'segment',
      location: { raw: '1931', textSpans: [{ segment: 'p1_s1', start, end: start + 4 }] },
    }
    const describe = new Map<string, MarkInfo>([[key, { name: 'year', value: '1931', word: null, style: 'link' }]])
    const onSelect = vi.fn()
    render(<TestMarkdown {...source} marks={{ describe, selected: key, savedLinks: [{ key, link }], onSelect }} />)
    const view = screen.getByLabelText('Parsed Markdown')
    expect(view.textContent).toBe(source.markdown)
    const visible = view.cloneNode(true) as HTMLElement
    visible.querySelectorAll('[hidden]').forEach(node => node.remove())
    expect(visible.textContent).toBe('Inventory 𝔸\n\nObject\tYear\nCafé 𝔸\t\ufeff1924\nCoin\t1931\n\nNotes.')
    const year = screen.getByRole('button', { name: 'year: 1931' })
    expect(year.textContent).toBe('1931')
    fireEvent.click(year)
    expect(onSelect).toHaveBeenCalledWith([key], year)
  })

  it('leaves other text, compact tables and uncertain layouts alone', () => {
    const raw = '\n\nName\t\nYear\t\n\n\n\nCoin\t\n1931'
    const other = ocrTable(raw)
    other.document.diagnostics = []
    const stale = ocrTable(raw)
    stale.markdown = stale.markdown.replace('Coin', 'Book')
    for (const source of [other, stale, ocrTable('Name\tYear\t\nCoin\t1931'),
      ocrTable(raw + '\t\nextra'), ocrTable(raw.slice(0, -4)), ocrTable('\n\nTitle\t\nSubtitle')]) {
      const { unmount } = render(<TestMarkdown {...source} marks={null} />)
      const view = screen.getByLabelText('Parsed Markdown')
      expect(view.textContent).toBe(source.markdown)
      expect(view.querySelector('[hidden]')).toBeNull()
      unmount()
    }
  })

  it('marks exact Article ranges on both pages and leaves the interposed footer plain', () => {
    const texts = ['Start. Café', 'Journal footer', 'résumé. End.']
    const segments = ['p1_s2', 'p1_s3', 'p2_s0']
    const markdown = texts.join('\n\n')
    const content_stream = texts.map((text, index) => ({ kind: 'paragraph', block_id: 'b_' + segments[index], text }))
    const anchors = content_stream.map(({ block_id, text }, index) => {
      const start = bytes(markdown.slice(0, markdown.indexOf(text)))
      return { kind: 'text', anchor_id: 'a_' + segments[index], block_id, markdown_span: { start, end: start + bytes(text) } }
    })
    const document = { content_stream, evidence_index: { anchors } } as unknown as ParsedDocument
    const location = { raw: 'Café\nrésumé', textSpans: [
      { segment: 'p1_s2', start: 7, end: 11 },
      { segment: 'p2_s0', start: 0, end: 6 },
    ] }
    const link: EvidenceLink = { evidenceAnchorId: 'a_p1_s2', resultPath: ['section'], precision: 'segment', location }
    const savedLinks = sourceEvidenceLinks(link, new Set(anchors.map(anchor => anchor.anchor_id))).map(link => ({ key, link }))
    const describe = new Map([[key, { name: 'section', value: 'Café résumé', word: null, style: 'link' as const }]])
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe, selected: key, savedLinks, onSelect: vi.fn() }} />)
    const marks = screen.getAllByRole('button', { name: 'section: Café résumé' })
    expect(marks.map(mark => mark.textContent)).toEqual(['Café', 'résumé'])
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(markdown)
  })

  it.each([null, 'name'])('keeps attribution context out of a precise value click with %s selected', selected => {
    const markdown = 'Name: Book\n\nYear: 1901'
    const anchors = ['Name: Book', 'Year: 1901'].map((text, index) => ({
      kind: 'text', anchor_id: `a_p1_s${index}`, block_id: `b_p1_s${index}`,
      markdown_span: { start: markdown.indexOf(text), end: markdown.indexOf(text) + text.length },
    }))
    const document = { evidence_index: { anchors }, content_stream: anchors.map((anchor, index) => ({
      block_id: anchor.block_id, kind: 'paragraph', text: index ? 'Year: 1901' : 'Name: Book',
    })) } as unknown as ParsedDocument
    const contextSpans = anchors.map((_, index) => ({ segment: `p1_s${index}`, start: 0, end: 10 }))
    const describe = new Map<string, MarkInfo>([['name', { name: 'Name', value: 'Book', word: null, style: 'link' }],
      ['year', { name: 'Year', value: '1901', word: null, style: 'link' }]])
    const savedLinks = [...describe].flatMap(([key, info], index) => sourceEvidenceLinks({
      resultPath: ['records', 0, key], evidenceAnchorId: anchors[index].anchor_id, precision: 'segment', contextSpans,
      location: { textSpans: [{ segment: `p1_s${index}`, start: 6, end: 10 }], raw: info.value },
    }, new Set(anchors.map(anchor => anchor.anchor_id))).map(link => ({ key, link })))
    const onSelect = vi.fn()
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe, selected, savedLinks, onSelect }} />)
    const year = screen.getByRole('button', { name: 'Year: 1901' })
    expect(year).toHaveTextContent(/^1901$/)
    expect(year).not.toHaveAttribute('aria-current')
    fireEvent.click(year)
    expect(onSelect).toHaveBeenCalledWith(['year'], year)
    expect(screen.getAllByRole('button')).toHaveLength(2)
    // The selected value's context is shown in its own segment too, around its mark.
    if (selected) expect(screen.getAllByTitle('Attribution context').map(each => each.textContent)).toEqual(['Name: ', 'Year: '])
  })

  it('marks a value at its anchor\'s byte span, past multi-byte text, and selects it', () => {
    const onSelect = vi.fn()
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: describe_, selected: key, onSelect }} />)
    const mark = screen.getByRole('button', { name: 'orientation: NE–SW' })
    expect(mark).toHaveTextContent(/^NE–SW$/)
    expect(mark).toHaveAttribute('aria-current', 'true')
    expect(mark).toHaveAttribute('data-evidence-anchor-id', 'a1')
    expect(screen.getByLabelText('Parsed Markdown')).toHaveTextContent('# Unit 7 Café wall: NE–SW aligned.')
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([key], mark)
  })

  it('marks a link no value describes without selecting it, and a passage it shares with a value selects the value', () => {
    const onSelect = vi.fn()
    const found = { key: 'found:0', link: { resultPath: ['records', 0], evidenceAnchorId: 'a1' } }
    const { rerender } = render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: describe_, selected: null, onSelect, savedLinks: [found] }} />)
    expect(screen.getByText('NE–SW')).toHaveClass('evidence-mark')
    expect(screen.queryByRole('button')).toBeNull()
    const value = { key, link: { resultPath: ['records', 0, 'orientation'], evidenceAnchorId: 'a1' } }
    rerender(<TestMarkdown markdown={markdown} document={document} marks={{ describe: describe_, selected: null, onSelect, savedLinks: [value, found] }} />)
    const mark = screen.getByRole('button', { name: 'orientation: NE–SW' })
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([key], mark)
  })

  it('labels an early text match as an unverified preview and lets it select its saved value',()=>{
    const onSelect=vi.fn()
    const preview=new Map([[key,{...describe_.get(key)!,name:'orientation (preview, not verified)',style:'preview' as const}]])
    render(<TestMarkdown markdown={markdown} document={document} marks={{describe:preview,selected:null,onSelect}}/>)
    const mark=screen.getByRole('button',{name:'orientation (preview, not verified): NE–SW'})
    expect(mark).toHaveClass('preview')
    expect(mark).not.toHaveClass('decided')
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([key],mark)
  })

  it('keeps a shared passage provisional until every highlighted value is verified', () => {
    const previewKey = 'preview'
    const marks = { describe: new Map<string, MarkInfo>([...describe_, [previewKey, {
      ...describe_.get(key)!, name: 'axis (preview, not verified)', style: 'preview' as const,
    }]]), selected: null, onSelect: vi.fn() }
    const { rerender } = render(<TestMarkdown markdown={markdown} document={document} marks={marks} />)
    expect(screen.getByRole('button', { name: /orientation: NE–SW; axis \(preview, not verified\)/ }).classList.contains('preview')).toBe(true)
    const verified = new Map(marks.describe).set(previewKey, { ...describe_.get(key)!, name: 'axis' })
    rerender(<TestMarkdown markdown={markdown} document={document} marks={{ ...marks, describe: verified }} />)
    expect(screen.getByRole('button', { name: 'orientation: NE–SW; axis: NE–SW' })).toHaveClass('link')
  })

  it('says when there is no Markdown', () => {
    render(<TestMarkdown markdown={null} document={null} marks={null} />)
    expect(screen.getByText('Markdown unavailable')).toBeInTheDocument()
  })
})

describe('attribution context in the value\'s own segment', () => {
  const passage = 'Name: Smith Rome 1901'
  const anchor = { kind: 'text', anchor_id: 'a_p1_s0', block_id: 'b_p1_s0', markdown_span: { start: 0, end: bytes(passage) } }
  const document = { evidence_index: { anchors: [anchor] },
    content_stream: [{ block_id: 'b_p1_s0', kind: 'paragraph', text: passage }] } as unknown as ParsedDocument
  const describe = new Map<string, MarkInfo>([['name', { name: 'Name', value: 'Smith', word: null, style: 'link' }],
    ['year', { name: 'Year', value: '1901', word: null, style: 'link' }]])
  const saved = (key: string, value: [number, number], context: [number, number]) => sourceEvidenceLinks({
    resultPath: ['records', 0, key], evidenceAnchorId: 'a_p1_s0', precision: 'segment',
    location: { textSpans: [{ segment: 'p1_s0', start: value[0], end: value[1] }], raw: passage.slice(...value) },
    contextSpans: [{ segment: 'p1_s0', start: context[0], end: context[1] }],
  }, new Set(['a_p1_s0'])).map(link => ({ key, link }))
  const shown = (selected: string | null, savedLinks: RailMarkState['savedLinks'], onSelect = vi.fn()) =>
    render(<TestMarkdown markdown={passage} document={document} marks={{ describe, selected, savedLinks, onSelect }} />)
  const contexts = () => screen.queryAllByTitle('Attribution context').map(each => each.textContent)

  it('shows the selected value\'s mark and its context beside it', () => {
    shown('name', saved('name', [6, 11], [12, 21]))
    const name = screen.getByRole('button', { name: 'Name: Smith' })
    expect(name.textContent).toBe('Smith')
    expect(name).toHaveAttribute('aria-current', 'true')
    expect(contexts()).toEqual(['Rome 1901'])
    expect(screen.getByTitle('Attribution context').tagName).toBe('SPAN')
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(passage)
  })

  it('keeps context unmarked while its value is not selected', () => {
    shown(null, saved('name', [6, 11], [12, 21]))
    expect(screen.getByRole('button', { name: 'Name: Smith' }).textContent).toBe('Smith')
    expect(contexts()).toEqual([])
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(passage)
  })

  it('keeps the value\'s mark whole inside a record range that contains it', () => {
    const onSelect = vi.fn()
    shown('name', saved('name', [6, 11], [0, 21]), onSelect)
    const name = screen.getByRole('button', { name: 'Name: Smith' })
    expect(name.textContent).toBe('Smith')
    expect(name.querySelector('button, [title]')).toBeNull()
    expect(contexts()).toEqual(['Name: ', ' Rome 1901'])
    fireEvent.click(name)
    expect(onSelect).toHaveBeenCalledWith(['name'], name)
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(passage)
  })

  it.each([null, 'year'])('selects one value, not the others in its record, with %s selected', selected => {
    const onSelect = vi.fn()
    shown(selected, [...saved('name', [6, 11], [0, 21]), ...saved('year', [17, 21], [0, 21])], onSelect)
    const name = screen.getByRole('button', { name: 'Name: Smith' }), year = screen.getByRole('button', { name: 'Year: 1901' })
    expect(screen.getAllByRole('button')).toHaveLength(2)
    expect(name).not.toHaveAttribute('aria-current')
    if (selected) expect(year).toHaveAttribute('aria-current', 'true')
    fireEvent.click(name)
    expect(onSelect).toHaveBeenLastCalledWith(['name'], name)
    fireEvent.click(year)
    expect(onSelect).toHaveBeenLastCalledWith(['year'], year)
    expect(contexts()).toEqual(selected ? ['Name: ', ' Rome '] : [])
  })
})

describe('saved table-cell evidence', () => {
  const before = 'Café 🧱\n\n', body = 'Places: Café 🧱\nPort\tRegion\nParis\tWest\nParis\tEast'
  const cellId = 'a_p2_s0_r2_c0', regionId = 'a_p2_s0_r2_c1'
  const source = { markdown: before + body, document: {
    content_stream: [{ kind: 'table', parser: 'kei-exp', block_id: 'b_p2_s0', table_id: 't_p2_s0',
      markdown_span: { start: bytes(before), end: bytes(before + body) } }],
    evidence_index: { anchors: [
      { kind: 'table_cell', anchor_id: cellId, logical_table_id: 't_p2_s0', cell_id: 'r2_c0', canonical_row: 2, canonical_column: 0 },
      { kind: 'table_cell', anchor_id: regionId, logical_table_id: 't_p2_s0', cell_id: 'r2_c1', canonical_row: 2, canonical_column: 1 },
    ] },
  } as unknown as ParsedDocument }
  const place = 'place', region = 'region'
  const describe = new Map([
    [place, { name: 'place', value: 'Paris', word: null, style: 'link' as const }],
    [region, { name: 'region', value: 'East', word: null, style: 'link' as const }],
  ])
  const start = Array.from(body.slice(0, body.lastIndexOf('Paris'))).length
  const grounding: NonNullable<EvidenceLink['grounding']> = { linkedBy: 'verification', support: 'literal',
    precision: 'cell', raw: 'Paris', textSpans: [{ segment: 'p2_s0', start, end: start + 5 }], alternatives: [], itemSpans: null }
  const link: EvidenceLink = { resultPath: ['records', 1, 'place'], evidenceAnchorId: cellId, precision: 'cell', grounding }

  it('keeps a whole-table context anchor from hiding the precise cell values', () => {
    const anchor = { kind: 'text', anchor_id: 'a_p2_s0', block_id: 'b_p2_s0',
      markdown_span: { start: bytes(before), end: bytes(before + body) } }
    const document = { ...source.document, evidence_index: { anchors: [...source.document.evidence_index.anchors, anchor] } } as ParsedDocument
    const onSelect = vi.fn()
    render(<TestMarkdown markdown={source.markdown} document={document} marks={{ describe, selected: region, onSelect,
      savedLinks: [{ key: place, link }, ...sourceEvidenceLinks({ resultPath: ['records', 0, 'region'],
        evidenceAnchorId: 'a_elsewhere', contextSpans: [{ segment: 'p2_s0', start: 0, end: body.length }] },
        new Set(['a_p2_s0'])).map(link => ({ key: region, link }))] }} />)
    const mark = screen.getByRole('button', { name: 'place: Paris' })
    expect(mark.textContent).toBe('Paris')
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([place], mark)
  })

  it('marks saved cell offsets in their table block, keeping the cell identity and repeated rows distinct', () => {
    const onSelect = vi.fn()
    render(<TestMarkdown {...source} marks={{ describe, selected: place, onSelect, savedLinks: [
      { key: place, link }, { key: region, link: { ...link, evidenceAnchorId: regionId, grounding: { ...grounding,
        raw: 'East', textSpans: [{ segment: 'p2_s0', start: start + 6, end: start + 10 }] } } },
    ] }} />)
    const mark = screen.getByRole('button', { name: 'place: Paris' })
    expect(mark.textContent).toBe('Paris')
    expect(mark.previousSibling?.textContent).toContain('Paris\tWest\n')
    expect(mark).toHaveAttribute('data-evidence-anchor-id', cellId)
    expect(mark).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'region: East' }).textContent).toBe('East')
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([place], mark)
  })

  it.each([
    ['missing spans', undefined],
    ['supporting evidence', { ...grounding, support: 'supporting' as const }],
    ['different raw text', { ...grounding, raw: 'Lyon' }],
    ['a foreign table', { ...grounding, textSpans: [{ segment: 'p1_s0', start, end: start + 5 }] }],
    ['out-of-range offsets', { ...grounding, textSpans: [{ segment: 'p2_s0', start, end: 999 }] }],
  ] as const)('does not guess a cell position for %s', (_, grounding) => {
    render(<TestMarkdown {...source} marks={{ describe, selected: null, onSelect: vi.fn(),
      savedLinks: [{ key: place, link: { ...link, grounding } }] }} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
  })

  it('does not assume another producer writes raw canonical table text', () => {
    const document = { ...source.document, content_stream: source.document.content_stream.map(block => ({ ...block, parser: 'other' })) }
    render(<TestMarkdown markdown={source.markdown} document={document} marks={{ describe, selected: null, onSelect: vi.fn(),
      savedLinks: [{ key: place, link }] }} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
  })
})

describe('the values in one passage', () => {
  it('names a value once when its model and correction Evidence share the passage, lit while one of its parts is chosen', () => {
    const edited = { name: 'orientation', value: 'N–S', word: 'Edited', style: 'link' as const, anchorId: 'a1' }
    const link = { resultPath: ['records', 0, 'orientation'], evidenceAnchorId: 'a1' }
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: new Map([['v', edited], ['v#correction', edited]]),
      selected: 'v#["records",0,"orientation","x"]', onSelect: vi.fn(), savedLinks: [{ key: 'v', link }, { key: 'v#correction', link, occurrenceIds: ['o1'] }] }} />)
    expect(screen.getByRole('button', { name: 'orientation: N–S, Edited' })).toHaveAttribute('aria-current', 'true')
  })

  it('names two values that read alike in one passage, from two records, twice', () => {
    const harlow = { name: 'place', value: 'Harlow', word: null, style: 'link' as const, anchorId: 'a1' }
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: new Map([['v', harlow], ['w', harlow]]), selected: null, onSelect: vi.fn() }} />)
    expect(screen.getByRole('button', { name: 'place: Harlow; place: Harlow' })).toBeInTheDocument()
  })

  it('selects all linked fields directly from their shared mark', () => {
    const two = new Map([...describe_, [JSON.stringify(['records', 0, 'site']), { name: 'site', value: 'Elmbrooke', word: null, style: 'link' as const, anchorId: 'a1' }]])
    const onSelect = vi.fn()
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: two, selected: null, onSelect }} />)
    const mark = screen.getByRole('button', { name: 'orientation: NE–SW; site: Elmbrooke' })
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([...two.keys()], mark)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('names its values under the pointer, and is lit while one of them is hovered in Results', () => {
    const channel = createSelectionChannel(), onHover = vi.spyOn(channel, 'hover')
    render(<TestMarkdown channel={channel} markdown={markdown} document={document} marks={{ describe: describe_, selected: null, onSelect: vi.fn() }} />)
    const mark = screen.getByRole('button', { name: 'orientation: NE–SW' })
    expect(mark).not.toHaveClass('hovered')
    expect(mark).not.toHaveAttribute('title')
    expect(mark).toHaveAttribute('data-name', 'orientation')
    // The pointer's own movement lights it; a mark that scrolls in under a still pointer gets only `mouseenter`.
    fireEvent.mouseEnter(mark)
    expect(onHover).not.toHaveBeenCalled()
    fireEvent.mouseMove(mark)
    expect(onHover).toHaveBeenLastCalledWith([key])
    fireEvent.mouseLeave(mark)
    expect(onHover).toHaveBeenLastCalledWith(null)
    act(() => channel.hover([key]))
    expect(mark).toHaveClass('hovered')
  })
})

describe('mark visibility preserves the Markdown source', () => {
  it('leaves unselected source text readable when marks are off', () => {
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: describe_, selected: null, onSelect: vi.fn() }} marksShown={false} />)
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(markdown)
    expect(screen.queryByRole('button', { name: 'orientation: NE–SW' })).toBeNull()
  })
  it('keeps the selected mark when marks are off', () => {
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe: describe_, selected: key, onSelect: vi.fn() }} marksShown={false} />)
    expect(screen.getByRole('button', { name: 'orientation: NE–SW' })).toHaveAttribute('aria-current', 'true')
  })
  it('never marks a page-only link as a precise passage', () => {
    const describe = new Map([[key, { ...describe_.get(key)!, precision: 'input' as const }]])
    render(<TestMarkdown markdown={markdown} document={document} marks={{ describe, selected: key, onSelect: vi.fn(), savedLinks: [{ key, link: { resultPath: ['field'], evidenceAnchorId: 'a1', precision: 'input' } }] }} />)
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(markdown)
    expect(screen.queryByRole('button', { name: 'orientation: NE–SW' })).toBeNull()
  })
})

describe('one-by-one in Markdown, as on the page', () => {
  const passage = 'The wall faces NE–SW here.', markdown = `Intro line\n\n${passage}`
  const anchor = { kind: 'text', anchor_id: 'a_p1_s1', block_id: 'b_p1_s1', markdown_span: { start: bytes('Intro line\n\n'), end: bytes(markdown) } }
  const document = { content_stream: [{ kind: 'paragraph', block_id: 'b_p1_s1', text: passage }], evidence_index: { anchors: [anchor] } } as unknown as ParsedDocument
  const at = Array.from(passage).indexOf('N')
  const link: EvidenceLink = { resultPath: ['orientation'], evidenceAnchorId: anchor.anchor_id, precision: 'segment',
    location: { raw: 'NE–SW', textSpans: [{ segment: 'p1_s1', start: at, end: at + 5 }] } }
  const marks = (selected: string | null) => ({ describe: describe_, selected, savedLinks: [{ key, link }], onSelect: vi.fn() })
  const pre = () => screen.getByLabelText('Parsed Markdown')
  const focus = () => [...pre().querySelectorAll('.evidence-focus')].map(element => element.textContent).join('')

  it('fades the text around the followed passage and keeps the whole passage, its mark included, clear', () => {
    const { rerender } = render(<TestMarkdown markdown={markdown} document={document} marks={marks(key)} />)
    expect(pre()).not.toHaveClass('evidence-dimmed')
    rerender(<TestMarkdown markdown={markdown} document={document} marks={marks(key)} dim={link} />)
    expect(pre()).toHaveClass('evidence-dimmed')
    expect(focus()).toBe(passage)
    expect(screen.getByRole('button', { name: 'orientation: NE–SW' })).toHaveClass('evidence-focus', 'selected')
    expect(pre().textContent).toBe(markdown)
    // A selected mark already shows where the passage is: no outline besides it.
    expect(pre().querySelector('.parsed-evidence-focus')).toBeNull()
  })
  it('keeps the passage clear with "Highlight everything" off, and outlines it when no selected mark shows it', () => {
    render(<TestMarkdown markdown={markdown} document={document} marks={marks(null)} dim={link} marksShown={false} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(focus()).toBe(passage)
    expect([...pre().querySelectorAll('.parsed-evidence-focus')].map(element => element.textContent).join('')).toBe(passage)
  })
  it('fades nothing while the marks are not shown', () => {
    render(<TestMarkdown markdown={markdown} document={document} marks={marks(key)} dim={link} active={false} />)
    expect(pre()).not.toHaveClass('evidence-dimmed')
    expect(pre().querySelector('.evidence-focus')).toBeNull()
  })
  it('keeps a followed cell\'s own words clear, never the whole table, and its other cells marked', () => {
    const body = 'Port\tRegion\nParis\tEast', before = 'Intro\n\n'
    const document = { content_stream: [{ kind: 'table', parser: 'kei-exp', block_id: 'b_p2_s0', table_id: 't_p2_s0',
      markdown_span: { start: bytes(before), end: bytes(before + body) } }], evidence_index: { anchors: [
      { kind: 'table_cell', anchor_id: 'c0', logical_table_id: 't_p2_s0' }, { kind: 'table_cell', anchor_id: 'c1', logical_table_id: 't_p2_s0' }] } } as unknown as ParsedDocument
    const cell = (anchor: string, raw: string): EvidenceLink => {
      const start = body.indexOf(raw)
      return { resultPath: [anchor], evidenceAnchorId: anchor, precision: 'cell', grounding: { linkedBy: 'verification', support: 'literal',
        precision: 'cell', raw, textSpans: [{ segment: 'p2_s0', start, end: start + raw.length }], alternatives: [], itemSpans: null } }
    }
    const describe = new Map([['place', { name: 'place', value: 'Paris', word: null, style: 'link' as const }],
      ['region', { name: 'region', value: 'East', word: null, style: 'link' as const }]])
    render(<TestMarkdown markdown={before + body} document={document} dim={cell('c0', 'Paris')} marks={{ describe, selected: 'place', onSelect: vi.fn(),
      savedLinks: [{ key: 'place', link: cell('c0', 'Paris') }, { key: 'region', link: cell('c1', 'East') }] }} />)
    expect(pre()).toHaveClass('evidence-dimmed')
    expect(focus()).toBe('Paris')
    expect(screen.getByRole('button', { name: 'region: East' })).not.toHaveClass('evidence-focus')
  })
  it('ticks every mark over the scrollbar, the selected one in the accent', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(100)
    try {
      const overview = { current: window.document.createElement('div') }
      const describe = new Map<string, MarkInfo>([...describe_, ['wall', { name: 'wall', value: 'wall', word: null, style: 'link' }]])
      const wallAt = passage.indexOf('wall')
      render(<TestMarkdown markdown={markdown} document={document} overviewRef={overview} marks={{ describe, selected: key, onSelect: vi.fn(), savedLinks: [
        { key, link }, { key: 'wall', link: { ...link, resultPath: ['wall'], location: { raw: 'wall', textSpans: [{ segment: 'p1_s1', start: wallAt, end: wallAt + 4 }] } } }] }} />)
      expect(overview.current.querySelectorAll('.evidence-tick')).toHaveLength(2)
      expect(overview.current.querySelectorAll('.evidence-tick.selected')).toHaveLength(1)
      cleanup()
      expect(overview.current.children).toHaveLength(0)
    } finally {
      height.mockRestore()
    }
  })
})

describe('saved value spans in Markdown', () => {
  const passage = 'Café 🧭: Paris, puis Paris.'
  const anchorId = 'a_p1_s0'
  const valueKey = 'place'
  const descriptions = new Map([[valueKey, { name: 'place', value: 'Paris', word: null, style: 'link' as const }]])
  const spans = (start: number, end: number) => [{ segment: 'p1_s0', start, end }]
  const second = Array.from(passage.slice(0, passage.lastIndexOf('Paris'))).length
  const located: EvidenceLink = { resultPath: ['place'], evidenceAnchorId: anchorId,
    location: { textSpans: spans(second, second + 5), raw: 'Paris' } }
  const fixture = (kind: 'paragraph' | 'heading' | 'code' = 'paragraph') => {
    const body = kind === 'heading' ? `## ${passage}` : kind === 'code' ? `\`\`\`text\n${passage}\n\`\`\`` : passage
    const before = '# Préface\n\n'
    const span = { start: bytes(before), end: bytes(before + body) }
    return { markdown: before + body + '\n', document: {
      content_stream: [{ kind, block_id: 'b_p1_s0', text: passage, level: 2, language: 'text' }],
      evidence_index: { anchors: [{ kind: 'text', anchor_id: anchorId, block_id: 'b_p1_s0', markdown_span: span }] },
    } as unknown as ParsedDocument }
  }

  it('marks only the saved occurrence past accents and an astral character, without PDF value boxes', () => {
    const onSelect = vi.fn(), source = fixture()
    render(<TestMarkdown {...source} marks={{ describe: descriptions, selected: valueKey, onSelect, savedLinks: [{ key: valueKey, link: located }] }} />)
    const mark = screen.getByRole('button', { name: 'place: Paris' })
    expect(mark.textContent).toBe('Paris')
    expect(mark.previousSibling?.textContent).toContain('Paris, puis ')
    expect(mark).toHaveAttribute('aria-current', 'true')
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([valueKey], mark)
  })

  it.each(['heading', 'code'] as const)('maps canonical offsets past a %s wrapper', kind => {
    const source = fixture(kind)
    render(<TestMarkdown {...source} marks={{ describe: descriptions, selected: null, onSelect: vi.fn(), savedLinks: [{ key: valueKey, link: located }] }} />)
    expect(screen.getByRole('button', { name: 'place: Paris' }).textContent).toBe('Paris')
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
  })

  const literal: EvidenceLink['grounding'] = { linkedBy: 'verification', support: 'literal', textSpans: spans(second, second + 5),
    alternatives: [], precision: 'segment', raw: 'Paris', itemSpans: null }
  it.each([['verified literal', literal]] as const)('uses %s grounding spans', (_, grounding) => {
    render(<TestMarkdown {...fixture()} marks={{ describe: descriptions, selected: null, onSelect: vi.fn(),
      savedLinks: [{ key: valueKey, link: { ...located, location: undefined, grounding } }] }} />)
    expect(screen.getByRole('button', { name: 'place: Paris' }).textContent).toBe('Paris')
  })

  it.each([
    ['no location', { ...located, location: undefined }],
    ['out-of-range location', { ...located, location: { raw: 'Paris', textSpans: spans(second, 999) } }],
    ['a foreign segment', { ...located, location: { raw: 'Paris', textSpans: [{ segment: 'p2_s0', start: second, end: second + 5 }] } }],
    ['supporting evidence', { ...located, location: undefined, grounding: { ...literal, support: 'supporting' as const } }],
  ] as const)('keeps the passage for %s', (_, link) => {
    render(<TestMarkdown {...fixture()} marks={{ describe: descriptions, selected: null, onSelect: vi.fn(), savedLinks: [{ key: valueKey, link }] }} />)
    expect(screen.getByRole('button', { name: 'place: Paris' }).textContent).toBe(passage)
  })

  it('keeps the passage when its Markdown no longer matches the canonical block', () => {
    const source = fixture()
    const changed = source.markdown.replace('Café', 'Cafe')
    // Retain a valid byte span for the changed Markdown, but the original canonical text.
    const anchor = source.document.evidence_index.anchors[0]!
    if (anchor.kind === 'text') anchor.markdown_span.end--
    render(<TestMarkdown {...source} markdown={changed} marks={{ describe: descriptions, selected: null, onSelect: vi.fn(), savedLinks: [{ key: valueKey, link: located }] }} />)
    expect(screen.getByRole('button', { name: 'place: Paris' }).textContent).toBe(passage.replace('Café', 'Cafe'))
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(changed)
  })

  it('selects distinct values in one passage separately and keeps only the selected mark when marks are hidden', () => {
    const first = 8, firstKey = 'first'
    const source = fixture(), onSelect = vi.fn()
    const describe = new Map([...descriptions, [firstKey, { ...descriptions.get(valueKey)!, name: 'first place' }]])
    const savedLinks = [{ key: firstKey, link: { ...located, location: { raw: 'Paris', textSpans: spans(first, first + 5) } } }, { key: valueKey, link: located }]
    const marks = { describe, selected: valueKey, onSelect, savedLinks }
    const { rerender } = render(<TestMarkdown {...source} marks={marks} />)
    const mark = screen.getByRole('button', { name: 'first place: Paris' })
    expect(mark.textContent).toBe('Paris')
    fireEvent.click(mark)
    expect(onSelect).toHaveBeenCalledWith([firstKey], mark)
    rerender(<TestMarkdown {...source} marks={marks} marksShown={false} />)
    expect(screen.queryByRole('button', { name: 'first place: Paris' })).toBeNull()
    expect(screen.getByRole('button', { name: 'place: Paris' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
  })

  it('keeps overlapping values selectable without nesting buttons or duplicating source text', () => {
    const source = fixture(), onSelect = vi.fn(), widerKey = 'phrase'
    const describe = new Map([...descriptions, [widerKey, { ...descriptions.get(valueKey)!, name: 'phrase', value: 'puis Paris' }]])
    render(<TestMarkdown {...source} marks={{ describe, selected: null, onSelect, savedLinks: [
      { key: valueKey, link: located },
      { key: widerKey, link: { ...located, location: { raw: 'puis Paris', textSpans: spans(second - 5, second + 5) } } },
    ] }} />)
    const shared = screen.getByRole('button', { name: 'place: Paris; phrase: puis Paris' })
    expect(shared.textContent).toBe('Paris')
    expect(screen.getByRole('button', { name: 'phrase: puis Paris' }).textContent).toBe('puis ')
    fireEvent.click(shared)
    expect(onSelect).toHaveBeenCalledWith([valueKey, widerKey], shared)
    expect(shared.querySelector('button')).toBeNull()
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
  })

  it('retains a fallback value alongside a precisely located value in the same passage', () => {
    const source = fixture(), onSelect = vi.fn(), fallbackKey = 'context'
    const describe = new Map([...descriptions, [fallbackKey, { ...descriptions.get(valueKey)!, name: 'context' }]])
    render(<TestMarkdown {...source} marks={{ describe, selected: null, onSelect, savedLinks: [
      { key: valueKey, link: located }, { key: fallbackKey, link: { ...located, location: undefined } },
    ] }} />)
    const shared = screen.getByRole('button', { name: 'place: Paris; context: Paris' })
    expect(shared.textContent).toBe('Paris')
    const context = screen.getAllByRole('button', { name: 'context: Paris' })[0]!
    fireEvent.click(context)
    expect(onSelect).toHaveBeenCalledWith([fallbackKey], context)
    expect(screen.getByLabelText('Parsed Markdown').textContent).toBe(source.markdown)
  })

  it('marks location.alternatives across spans and distinguishes current vs sibling occurrence', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(100)
    try {
      const overview = { current: window.document.createElement('div') }
      const source = fixture()
      const first = Array.from(passage.slice(0, passage.indexOf('Paris'))).length
      const repeatedLink: EvidenceLink = {
        resultPath: ['place'],
        evidenceAnchorId: anchorId,
        location: {
          textSpans: spans(first, first + 5),
          alternatives: [spans(second, second + 5)],
          raw: 'Paris',
        },
      }
      const occurrences = [
        { key: valueKey, index: 0, total: 2, anchorId, spans: spans(first, first + 5) },
        { key: valueKey, index: 1, total: 2, anchorId, spans: spans(second, second + 5) },
      ]
      const onSelect = vi.fn()
      const { rerender } = render(<TestMarkdown {...source} overviewRef={overview} marks={{
        describe: descriptions,
        selected: valueKey,
        onSelect,
        savedLinks: [{ key: valueKey, link: repeatedLink }],
        occurrences,
        currentOccurrence: 0,
      }} />)
      const m1 = screen.getByRole('button', { name: 'place: Paris, occurrence 1 of 2' })
      const m2 = screen.getByRole('button', { name: 'place: Paris, occurrence 2 of 2' })
      expect(m1).toHaveClass('selected', 'current')
      expect(m1).toHaveAttribute('aria-current', 'true')
      expect(m2).toHaveClass('selected')
      expect(m2).not.toHaveClass('current')
      expect(m2).not.toHaveAttribute('aria-current')

      const ticks = [...overview.current.querySelectorAll('.evidence-tick')]
      expect(ticks).toHaveLength(2)
      expect(ticks[0]).toHaveClass('selected', 'current')
      expect(ticks[1]).toHaveClass('selected')
      expect(ticks[1]).not.toHaveClass('current')

      fireEvent.click(m2)
      expect(onSelect).toHaveBeenCalledWith([valueKey], m2)

      rerender(<TestMarkdown {...source} overviewRef={overview} marks={{
        describe: descriptions,
        selected: valueKey,
        onSelect,
        savedLinks: [{ key: valueKey, link: repeatedLink }],
        occurrences,
        currentOccurrence: 1,
      }} />)
      expect(m1).not.toHaveClass('current')
      expect(m1).not.toHaveAttribute('aria-current')
      expect(m2).toHaveClass('current')
      expect(m2).toHaveAttribute('aria-current', 'true')
    } finally {
      height.mockRestore()
    }
  })
})
