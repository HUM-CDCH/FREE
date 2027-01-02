import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { durableValueSchema, sourceRange, type DurableValue, type SourceRange } from 'extraction/durable-contract'
import { isRecord, parseSavedSchemaDefinition, schemaNodesToZod, strategyOf, schemaPathNames } from 'extraction/schema'
import { segmentPage } from 'extraction/parsed-document'
import { cellNode } from 'extraction/table-cell-review'
import { fingerprint, type Job, type Packet, type Queue } from './queue.ts'
import type { Library, Source } from './library.ts'
import { isRetiredNativePlaceholder } from './durable-helpers.ts'
import { scalar, printed, evidence, type DisplayValue } from './citations.ts'

type Link = DurableValue['evidence'][number]['producer']
type Span = SourceRange & { cell?: string }

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid extraction snapshot')
}

type Cell = { cell_id: string; start: number; end: number; row: number; rowspan: number; bbox_pt: number[] | null }
type Block = { status: string; text: string; bbox_pt: number[]; boxes_pt?: number[][]; extent: string; table?: { cells: Cell[] } }
type Page = { generation: string; page: number; size_pt: number[]; segments: Block[] }

function sourceIndex({ runDir: directory, generation, readPage }: Source & { readPage?: (page: number) => string }) {
  const pages = new Map<number, Page | null>()
  const glyphs = new Map<string, string[]>()

  function loadPage(page: number) {
    if (!pages.has(page)) {
      if (readPage) pages.set(page, null) // Do not retry a damaged page for each quote in a review.
      const raw = readPage ? readPage(page) : readFileSync(join(directory, 'result', 'pages', page + '.json'), 'utf8')
      const saved: Page = JSON.parse(raw)
      requireValid(saved.generation === generation && saved.page === page)
      pages.set(page, saved)
    }
    return pages.get(page)!
  }

  function pageSize(page: number): [number, number] {
    requireValid(Number.isInteger(page) && page >= 1)
    const { size_pt: [width, height] } = loadPage(page)
    requireValid(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)
    return [width, height]
  }

  function anchor(id: string, cellId?: string | null, boxes: number[][] = []) {
    const match = /^p([1-9]\d*)_s(0|[1-9]\d*)$/.exec(id)
    requireValid(match)
    const page = Number(match[1])
    const { segments, size_pt: [width, height] } = loadPage(page)
    const block = segments[Number(match[2])]
    requireValid(block?.status === 'ok' && block.text.trim())
    const cell = cellId ? block.table?.cells.find(c => c.cell_id === cellId) : undefined
    requireValid(!cellId || cell?.bbox_pt)
    const bbox = cell?.bbox_pt ?? block.bbox_pt
    const bounds = cell ? [bbox] : block.boxes_pt ?? [bbox]
    // Native value_mark allows two PDF points around the original anchor.
    for (const [a,b,c,d] of boxes) requireValid(a >= 0 && b >= 0 && c <= width && d <= height &&
      bounds.some(([l,t,r,f]) => a >= l-2 && b >= t-2 && c <= r+2 && d <= f+2))
    if (!glyphs.has(id)) glyphs.set(id, Array.from(block.text.replaceAll('\0', '\ufffd')))
    return { page, bbox, cell, table: block.table, chars: glyphs.get(id)!, precision: cell ? 'cell' : block.extent === 'input' ? 'input' : 'segment' }
  }

  function slice(span: Span, cellId?: string | null) {
    requireValid(sourceRange(span) && (!cellId || !span.cell || span.cell === cellId))
    const { chars, cell } = anchor(span.segment, cellId ?? span.cell)
    requireValid(span.end <= chars.length && (!cell || span.start >= cell.start && span.end <= cell.end))
    return chars.slice(span.start, span.end).join('')
  }

  function ranges(spans: unknown) {
    requireValid(Array.isArray(spans) && spans.length)
    for (const span of spans) slice(span)
  }

  function verifyBox(link: Extract<Link, { kind: 'box' }>, value: NonNullable<ReturnType<typeof scalar>>) {
    const [width, height] = pageSize(link.page)
    if (link.boxes_pt?.length) {
      for (const [a, b, c, d] of link.boxes_pt)
        requireValid(a >= 0 && b >= 0 && c <= width && d <= height && a < c && b < d)
      if (link.support === 'literal') requireValid(link.text.trim() && printed(value, link.text))
    } else {
      requireValid(link.text === '')
    }
  }

  function verify(link: Link, value: NonNullable<ReturnType<typeof scalar>>, scope?: Span[]) {
    if ('kind' in link) {
      verifyBox(link, value)
      return []
    }
    const { page, bbox, precision, cell, table, chars } = anchor(link.segment, link.cell, link.value_boxes_pt)
    requireValid(link.page === page && same(link.bbox_pt, bbox) && link.precision === precision)
    const inside = (s: Span) => !scope || link.linked_by === 'verification' || scope.some(r => r.segment === s.segment && r.start <= s.start && s.end <= r.end)
    const location = 'spans' in link ? link : link.location
    const context = link.context ?? ('spans' in link ? link.item : undefined)
    if (context) {
      ranges(context)
      requireValid(context.every(inside))
    }
    if ('spans' in link) {
      requireValid(link.verbatim === (link.support === 'literal') && link.spans[0].segment === link.segment)
      if (link.item) {
        requireValid(!link.context || same(link.item, link.context))
        // A list item can use a sibling column on the same row, never a different row.
        if (cell && table) for (const ref of link.item) if (ref.segment === link.segment)
          for (const c of table.cells) if (c.rowspan === 1 && c.start < ref.end && ref.start < c.end)
            requireValid(cell.row <= c.row && c.row < cell.row + cell.rowspan)
      }
    }
    if (!location) {
      requireValid(!scope && !link.value_boxes_pt && !link.alternative_boxes_pt)
      return chars
    }
    const occurrences = [location.spans, ...location.alternatives ?? []]
    for (const [index, spans] of occurrences.entries()) {
      requireValid(spans.length && spans.every(inside))
      const pieces = spans.map(span => slice(span, !index && span.segment === link.segment ? link.cell : undefined))
      if (!index) requireValid(location.raw === pieces.join('\n') || 'spans' in link && location.raw === pieces.join(''))
      if (link.verbatim && value.calendar && !('spans' in link)) {
        const { segment, start, end } = spans[0]
        const chars = glyphs.get(segment)!
        requireValid(pieces.length === 1 && printed(value, pieces[0]) &&
          !/[\p{L}\p{N}\p{M}]/u.test((chars[start - 1] ?? '') + (chars[end] ?? '')))
      } else if (index && link.verbatim && printed(value, location.raw))
        requireValid(printed(value, pieces.join('\n')) || printed(value, pieces.join('')))
    }
    for (const group of link.alternative_boxes_pt ?? []) {
      const occurrence = group.occurrence == null ? occurrences.find(spans => spans.some(s => s.segment === group.segment)) : occurrences[group.occurrence]
      requireValid(occurrence && occurrence.some(s => s.segment === group.segment))
      const plain = occurrence.map(({segment,start,end}) => ({segment,start,end}))
      requireValid(!group.spans || same(group.spans, plain))
      anchor(group.segment, group.cell, group.boxes_pt)
      for (const span of occurrence) if (span.segment === group.segment) slice(span, group.cell)
    }
    return chars
  }
  return { ranges, verify, verifyBox, anchor, pageSize, failed: (page: number) => pages.get(page) === null }
}

// Optional display context only. A single saved printing must fit its own short, single-line range.
export function reviewExcerpts(values: DisplayValue[], source: () => ReturnType<Library['reviewSource']>) {
  let index: ReturnType<typeof sourceIndex> | undefined
  for (const value of values) {
    if (value.grounding !== 'grounded' || value.disagreement || value.evidence.length !== 1) continue
    const { producer: link } = value.evidence[0]
    if ('kind' in link) continue
    if (index?.failed(link.page) || link.precision !== 'segment' || link.alternative_boxes_pt || link.context?.length !== 1) continue
    const location = 'spans' in link ? link : link.location
    if (location?.spans.length !== 1 || location.alternatives?.length) continue
    const { raw, spans: [span] } = location, [range] = link.context
    if (!raw.trim() || segmentPage(link.segment) !== link.page || range.segment !== link.segment ||
        span.segment !== range.segment || range.start > span.start || span.end > range.end ||
        range.end - range.start > 180 || range.start === span.start && range.end === span.end) continue
    const [hit] = evidence(value, link.path)
    if (!hit.area || hit.kind !== 'exact') continue
    try {
      index ??= sourceIndex(source())
      const chars = index.verify(link, scalar(value, link.path)!)
      const before = chars.slice(range.start, span.start).join('')
      const after = chars.slice(span.end, range.end).join('')
      const text = before + raw + after
      if ((before + after).trim() && !/[\r\n\u0085\u2028\u2029]/.test(text) &&
          text.indexOf(raw) === text.lastIndexOf(raw)) value.excerpt = { before, after }
    } catch { if (!index) return } // A missing source affects all rows, a bad page only its own.
  }
}

export function validator(source: Source, q?: Queue) {
  const index = sourceIndex(source)
  return (job: Job, { snapshot: { coverage, recordScopes, records, values } }: Packet) => {
    const { inputs } = job
    const { recordScope, schemaNodes } = parseSavedSchemaDefinition(inputs.schema)
    requireValid(recordScope && inputs.strategy === strategyOf(recordScope) && coverage.recordScope === recordScope &&
      source.id === inputs.sourceRevisionId && source.projectId === inputs.projectId && source.name === inputs.sourceName &&
      source.digest === inputs.sourceDigest && source.sha256 === inputs.sourceSha256 && source.generation === inputs.generation &&
      coverage.sourceGeneration === source.generation && same(source.info.incompletePages ?? [], inputs.incompletePages))
    if (inputs.replayKeyVersion === 4) {
      // The pinned conversion can be incomplete even when the PDF was read in full.
      requireValid(Array.isArray(coverage.incompletePages))
      for (const page of coverage.incompletePages) index.pageSize(page)
    } else {
      requireValid(same(coverage.incompletePages, inputs.incompletePages))
    }
    requireValid(!coverage.processingComplete || same(coverage.incompletePages, []))
    requireValid(isRecord(recordScopes) && Object.keys(recordScopes).length === records.length)
    const buildFields = (nodes: typeof schemaNodes) =>
      new Map(nodes.map(node => [node.id, { node, shape: schemaNodesToZod([node]) }]))
    const currentFields = buildFields(schemaNodes)
    const currentRecordFieldIds = schemaNodes.filter(n => !n.valueSource).map(n => n.id)
    const currentDocumentFieldIds = schemaNodes.filter(n => Boolean(n.valueSource)).map(n => n.id)
    // Accept retained values produced by any earlier selection belonging to the SAME job (#1),
    // validating each value against its own producing selection's schema revision and node definition,
    // and checking completion field coverage for each retained record against its own producing selection.
    const selectionsById = new Map<
      string,
      {
        schemaRevisionId: string
        ordinal: number
        fields: ReturnType<typeof buildFields>
        recordFieldIds: string[]
        documentFieldIds: string[]
      }
    >()
    let maxOrdinal = 0
    if (q) {
      for (const row of q.selections(job.id)) {
        maxOrdinal = Math.max(maxOrdinal, row.ordinal)
        try {
          const parsed = parseSavedSchemaDefinition(row.inputs.schema)
          selectionsById.set(row.id, {
            schemaRevisionId: row.inputs.schemaRevisionId,
            ordinal: row.ordinal,
            fields: buildFields(parsed.schemaNodes),
            recordFieldIds: parsed.schemaNodes.filter(n => !n.valueSource).map(n => n.id),
            documentFieldIds: parsed.schemaNodes.filter(n => Boolean(n.valueSource)).map(n => n.id),
          })
        } catch {
          /* ignore malformed historical selection; current selection is registered below */
        }
      }
    }
    const currentOrdinal = selectionsById.get(inputs.selectionId)?.ordinal ?? (maxOrdinal + 1)
    selectionsById.set(inputs.selectionId, {
      schemaRevisionId: inputs.schemaRevisionId,
      ordinal: currentOrdinal,
      fields: currentFields,
      recordFieldIds: currentRecordFieldIds,
      documentFieldIds: currentDocumentFieldIds,
    })
    const projection = records.map(() => ({} as Record<string, unknown>))
    const rowFieldIds = records.map(() => new Set<string>())
    const rowRecordSelections = records.map(() => new Set<string>())
    const scopes = records.map((_, row) => {
      const scope = recordScopes[row]
      if (recordScope === 'document') requireValid(row === 0 && scope === 'document')
      else if (isRecord(scope) && Array.isArray(scope.ranges)) index.ranges(scope.ranges)
      else if (
        isRecord(scope) && typeof scope.page === 'number' && Number.isInteger(scope.page) && scope.page >= 1
        && typeof scope.line === 'number' && Number.isInteger(scope.line) && scope.line >= 1
        && typeof scope.row === 'number' && Number.isInteger(scope.row) && scope.row >= 0
      ) {
        index.pageSize(scope.page)
      }
      else index.ranges(scope)
      const scopeRanges = Array.isArray(scope)
        ? scope
        : isRecord(scope) && Array.isArray(scope.ranges)
          ? (scope.ranges as Span[])
          : undefined
      return { ranges: scopeRanges, id: fingerprint(['record', source.id, scope]) }
    })
    const document = { id: fingerprint(['record', source.id, 'document-fields']), ranges: undefined }
    const seen = new Set<string>()
    for (const raw of values) {
      const value = durableValueSchema.parse(raw)
      const { id, recordId, fieldId, node, path, modelValue, processing, disagreement } = value
      const producing = selectionsById.get(value.selectionId)
      requireValid(producing && value.schemaRevisionId === producing.schemaRevisionId)
      const field = producing.fields.get(fieldId)
      requireValid(field && same(field.node, node) && modelValue !== undefined && same(raw, value))
      field.shape.parse({ [node.name]: modelValue })
      const [root, row, name] = path
      requireValid(root === 'records' && typeof row === 'number' && name === node.name && path.length === 3 &&
        (!node.valueSource || row === 0) && (node.valueSource !== 'source-filename' || modelValue === source.name))
      const owner = node.valueSource ? document : scopes[row]
      requireValid(owner && recordId === owner.id && id === fingerprint([recordId, fieldId]) && !seen.has(id))
      seen.add(id)
      requireValid((processing === 'saved') === (modelValue !== null || !!disagreement) &&
        (!coverage.processingComplete || processing === 'saved' || processing === 'absent') &&
        (value.grounding !== 'grounded' || value.evidence.length > 0))
      if (
        value.grounding === 'grounded'
        && value.evidence.length > 0
        && value.evidence.every(({ producer }) => 'kind' in producer && producer.kind === 'box')
      ) {
        requireValid(value.evidence.some(({ producer }) => 'kind' in producer && producer.kind === 'box' && Boolean(producer.boxes_pt?.length)))
      }
      for (const conflict of disagreement ?? []) {
        const part = cellNode(node, schemaPathNames(node, conflict.path)!)
        requireValid(part)
        const shape = schemaNodesToZod([part])
        for (const alternative of conflict.alternatives) {
          shape.parse({ [part.name]: alternative.value })
          for (const segment of alternative.segments) {
            const pageMatch = /^p([1-9]\d*)$/.exec(segment)
            if (pageMatch) index.pageSize(Number(pageMatch[1]))
            else index.anchor(segment)
          }
        }
      }
      for (const { producer } of value.evidence) {
        if ('partialRecord' in producer)
          requireValid(recordScope === 'document' && !coverage.processingComplete && value.grounding === 'provisional')
        const leaf = scalar(value, producer.path)
        requireValid(leaf !== undefined)
        index.verify(producer, leaf, owner.ranges)
      }
      if (!isRetiredNativePlaceholder(value)) {
        for (const record of node.valueSource ? projection : [projection[row]]) record[node.name] = modelValue
        for (const set of node.valueSource ? rowFieldIds : [rowFieldIds[row]]) set.add(fieldId)
        if (!node.valueSource) rowRecordSelections[row]!.add(value.selectionId)
      }
    }
    requireValid(same(records, projection))
    if (coverage.processingComplete) {
      requireValid(recordScope !== 'document' || records.length === 1)
      requireValid(
        rowFieldIds.every((ids, row) => {
          if (!currentDocumentFieldIds.every(fid => ids.has(fid))) return false
          const sels = rowRecordSelections[row]!
          if (sels.size === 0) return currentRecordFieldIds.length === 0
          let ownerSel: { ordinal: number; recordFieldIds: string[] } | undefined
          for (const selId of sels) {
            const candidate = selectionsById.get(selId)
            if (candidate && (!ownerSel || candidate.ordinal >= ownerSel.ordinal)) ownerSel = candidate
          }
          return ownerSel !== undefined && ownerSel.recordFieldIds.every(fid => ids.has(fid))
        }),
      )
    }
  }
}
