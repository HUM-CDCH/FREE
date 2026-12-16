import { describe, expect, it } from 'vitest'
import { METHOD_MESSAGES, REFERENCE_ARTICLE } from 'extraction/extraction-method'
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
    const { document_overflow, batches_version, ...preferences } = REFERENCE_ARTICLE
    expect(document_overflow).toBe('batches')
    expect(batches_version).toBe(2)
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
  const boundedToFull = resolvedExtractionMethod(
    models,
    { article: fullBase },
    'ARTICLE',
    { article: { ...fullBase, context: 'bounded' as const, document_overflow: 'batches' as const, batches_version: 2 as const } },
  )
  expect('article' in boundedToFull.settings && boundedToFull.settings.article.batches_version).toBe(2)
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
