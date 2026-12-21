import { describe, expect, it } from 'vitest'
import { METHOD_MESSAGES, REFERENCE_ARTICLE, type ArticleSettings } from 'extraction/extraction-method'
import {
  ARTICLE_SECTIONS, effectiveSummary, orderedArticle, orderedCatalog, resolvedExtractionMethod, settingsDelta,
  STARTING_POINTS, unavailableReason, withStartingPoint,
} from './advancedSettings'

describe('current Article controls', () => {
  it('offers the live controls and keeps their validation', () => {
    expect(ARTICLE_SECTIONS.flatMap(section => section.keys)).toEqual([
      'context', 'context_tokens', 'grouping', 'overlap_passages', 'rendering',
      'grounding', 'grounding_overflow', 'evidence_policy',
    ])
    expect(unavailableReason(REFERENCE_ARTICLE, 'overlap_passages', 1)).toBe(METHOD_MESSAGES.bounded)
    expect(unavailableReason(REFERENCE_ARTICLE, 'grouping', 'structural')).toBe(METHOD_MESSAGES.bounded)
    expect(unavailableReason(REFERENCE_ARTICLE, 'evidence_policy', 'schema')).toBe(METHOD_MESSAGES.schemaPolicy)
    expect(unavailableReason({ ...REFERENCE_ARTICLE, grounding: 'off', grounding_overflow: undefined }, 'grounding_overflow', 'windows')).toBe(METHOD_MESSAGES.overflow)
    expect(unavailableReason({ ...REFERENCE_ARTICLE, context: 'bounded', overlap_passages: 1 }, 'context', 'full')).toBeNull()
  })

  it('omits unset factors and keeps a stable key order', () => {
    const { document_overflow, batches_version, row_blocks, object_batches, ...preferences } = REFERENCE_ARTICLE
    expect(object_batches).toBe('split')
    expect(document_overflow).toBe('batches')
    expect(batches_version).toBe(2)
    expect(row_blocks).toBe('auto')
    const on = orderedArticle({ ...preferences, context: 'bounded', grouping: 'structural' })
    expect(Object.keys(orderedArticle({ ...on, grouping: undefined }))).toEqual(Object.keys(preferences).filter(key => key !== 'reading'))
    expect(orderedArticle(Object.fromEntries(Object.entries(REFERENCE_ARTICLE).reverse()))).toEqual(preferences)
  })

  it('describes the shared default and explicit changes', () => {
    expect(effectiveSummary(undefined)).toBe('Full source · Plain text · Source-label verification · Large checks in windows')
    const next = withStartingPoint(undefined, STARTING_POINTS[1]!)
    expect(next).toMatchObject({ context: 'bounded', grounding: 'spans', evidence_policy: 'schema' })
    expect(settingsDelta(REFERENCE_ARTICLE, next)).toContainEqual({ label: 'Verification', from: 'Source labels', to: 'Source spans' })
  })
})

it('keeps Catalog overrides in option order', () => {
  expect(Object.keys(orderedCatalog({ unified: { headings: false, candidates: 8, overlap: 2 } }).unified!))
    .toEqual(['overlap', 'candidates', 'headings'])
})

it('preserves admitted Article batches_version=2 pins on unchanged saves across omitted reading, source_batch and bounded contexts', () => {
  const models = { fields: 'default', reasoning: 'default' }
  const fullBase = {
    context: REFERENCE_ARTICLE.context,
    context_tokens: REFERENCE_ARTICLE.context_tokens,
    overlap_passages: REFERENCE_ARTICLE.overlap_passages,
    grounding: REFERENCE_ARTICLE.grounding,
    grounding_overflow: REFERENCE_ARTICLE.grounding_overflow,
  }
  const cases = [
    // NuExtract default admission: reading cleared, batches_version=2 preserved.
    { previous: { article: { ...fullBase, document_overflow: 'batches' as const, batches_version: 2 as const } }, draft: fullBase },
    // Explicit source_batch with batches_version=2.
    { previous: { article: { ...fullBase, reading: 'source_batch' as const, document_overflow: 'batches' as const, batches_version: 2 as const } }, draft: fullBase },
    // Bounded v2 admission with batches_version=2.
    { previous: { article: { ...fullBase, context: 'bounded' as const, document_overflow: 'batches' as const, batches_version: 2 as const } }, draft: { ...fullBase, context: 'bounded' as const } },
  ]
  for (const { previous, draft } of cases) {
    const resolved = resolvedExtractionMethod(models, { article: draft }, 'ARTICLE', previous)
    expect('article' in resolved.settings && resolved.settings.article).toEqual(previous.article)
  }
  // Changing from bounded v2 to full source_spans derives v2; changing from full source_spans to bounded clears batches_version.
  const fullToBounded = resolvedExtractionMethod(
    models,
    { article: { ...fullBase, context: 'bounded' as const } },
    'ARTICLE',
    { article: { ...REFERENCE_ARTICLE } },
  )
  expect('article' in fullToBounded.settings && fullToBounded.settings.article.batches_version).toBeUndefined()
  expect('article' in fullToBounded.settings && fullToBounded.settings.article.row_blocks).toBeUndefined()
  const boundedToFull = resolvedExtractionMethod(
    models,
    { article: fullBase },
    'ARTICLE',
    { article: { ...fullBase, context: 'bounded' as const, document_overflow: 'batches' as const, batches_version: 2 as const } },
  )
  expect('article' in boundedToFull.settings && boundedToFull.settings.article.batches_version).toBe(2)
  expect('article' in boundedToFull.settings && boundedToFull.settings.article.row_blocks).toBe('auto')
})

it('preserves prior.row_blocks (auto or omitted) on Change inputs / Adopt in the same reader regime', () => {
  const models = { fields: 'default', reasoning: 'default' }
  const fullBase = {
    context: REFERENCE_ARTICLE.context,
    context_tokens: REFERENCE_ARTICLE.context_tokens,
    overlap_passages: REFERENCE_ARTICLE.overlap_passages,
    grounding: REFERENCE_ARTICLE.grounding,
    grounding_overflow: REFERENCE_ARTICLE.grounding_overflow,
  }
  // 1) Historical source_spans admission without row_blocks (v2 or v1): unchanged save & unrelated edit omit row_blocks.
  const histV2 = { article: { ...fullBase, reading: 'source_spans' as const, document_overflow: 'batches' as const, batches_version: 2 as const } }
  const histV1 = { article: { ...fullBase, reading: 'source_spans' as const, document_overflow: 'batches' as const } }
  const historicalCases: { article: ArticleSettings }[] = [histV2, histV1]
  for (const previous of historicalCases) {
    const unchanged = resolvedExtractionMethod(models, { article: fullBase }, 'ARTICLE', previous)
    expect('article' in unchanged.settings && unchanged.settings.article).toEqual(previous.article)
    expect('article' in unchanged.settings && 'row_blocks' in unchanged.settings.article).toBe(false)
    const edited = resolvedExtractionMethod(models, { article: { ...fullBase, grounding_overflow: undefined } }, 'ARTICLE', previous)
    expect('article' in edited.settings && 'row_blocks' in edited.settings.article).toBe(false)
    expect('article' in edited.settings && edited.settings.article.batches_version).toBe(previous.article.batches_version)
  }
  // 2) Current REFERENCE_ARTICLE with row_blocks='auto': unchanged save & unrelated edit preserve row_blocks='auto'.
  const currentSaved = resolvedExtractionMethod(models, { article: fullBase }, 'ARTICLE', { article: REFERENCE_ARTICLE })
  expect('article' in currentSaved.settings && currentSaved.settings.article).toEqual(REFERENCE_ARTICLE)
  const currentEdited = resolvedExtractionMethod(models, { article: { ...fullBase, grounding_overflow: undefined } }, 'ARTICLE', { article: REFERENCE_ARTICLE })
  expect('article' in currentEdited.settings && currentEdited.settings.article.row_blocks).toBe('auto')
  // 3) NuExtract admission without reading/row_blocks: keeps both omitted.
  const nuPrev = { article: { ...fullBase, document_overflow: 'batches' as const, batches_version: 2 as const } }
  const nuResolved = resolvedExtractionMethod(models, { article: fullBase }, 'ARTICLE', nuPrev)
  expect('article' in nuResolved.settings && nuResolved.settings.article.reading).toBeUndefined()
  expect('article' in nuResolved.settings && nuResolved.settings.article.row_blocks).toBeUndefined()
  // 4) Switching from full source_spans with row_blocks='auto' to grounding='spans' clears row_blocks and batches_version.
  const toSpans = resolvedExtractionMethod(
    models,
    { article: { ...fullBase, grounding: 'spans' as const } },
    'ARTICLE',
    { article: REFERENCE_ARTICLE },
  )
  expect('article' in toSpans.settings && toSpans.settings.article.batches_version).toBeUndefined()
  expect('article' in toSpans.settings && toSpans.settings.article.row_blocks).toBeUndefined()
})

it('preserves admitted Article batches_version=2 across unrelated control edits within the same reader regime (R8-12)', () => {
  const models = { fields: 'default', reasoning: 'default' }
  const fullBase = {
    context: REFERENCE_ARTICLE.context,
    context_tokens: REFERENCE_ARTICLE.context_tokens,
    overlap_passages: REFERENCE_ARTICLE.overlap_passages,
    grounding: REFERENCE_ARTICLE.grounding,
    grounding_overflow: REFERENCE_ARTICLE.grounding_overflow,
  }
  // 1) Bounded v2 selection: changing ONLY context_tokens 8192 -> 12288 keeps batches_version=2.
  const boundedPrev = { article: { ...fullBase, context: 'bounded' as const, context_tokens: 8192, document_overflow: 'batches' as const, batches_version: 2 as const } }
  const boundedEdited = resolvedExtractionMethod(models, { article: { ...fullBase, context: 'bounded' as const, context_tokens: 12288 } }, 'ARTICLE', boundedPrev)
  expect('article' in boundedEdited.settings && boundedEdited.settings.article.batches_version).toBe(2)
  expect('article' in boundedEdited.settings && boundedEdited.settings.article.context_tokens).toBe(12288)
  // 2) Full selection with omitted reading (e.g. NuExtract) and batches_version=2: clearing grounding_overflow keeps batches_version=2 and omitted reading.
  const nuPrev = { article: { ...fullBase, document_overflow: 'batches' as const, batches_version: 2 as const } }
  const nuEdited = resolvedExtractionMethod(models, { article: { ...fullBase, grounding_overflow: undefined } }, 'ARTICLE', nuPrev)
  expect('article' in nuEdited.settings && nuEdited.settings.article.batches_version).toBe(2)
  expect('article' in nuEdited.settings && nuEdited.settings.article.reading).toBeUndefined()
  expect('article' in nuEdited.settings && nuEdited.settings.article.grounding_overflow).toBeUndefined()
})
