import { refuseUnusableTemplate } from './calculation-compatibility.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  accountMethod, activeMethod, activeSettings, articleSettingsSchema, canonicalArticle, canonicalExtractionSettings,
  canonicalIntent, extractionMethod, extractionSettingsIssues, extractionSettingsSchema,
  keiMethodOptions, METHOD_MESSAGES, REFERENCE_ARTICLE,
  type ExtractionSettings, storedSettings, unifiedCatalogSettingsSchema, UNIFIED_CATALOG_DEFAULTS,
  UNIFIED_CATALOG_DEFAULTS_VERSION, validateArticleOptions,
} from './extraction-method.js'
import { gliformerIssues } from './gliformer-compatibility.js'
import { ExtractionError } from './errors.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../apps/parsing_service/tests/fixtures/contracts/${name}.json`, import.meta.url), 'utf8'))
const EXPLORE = articleSettingsSchema.parse({ context: 'bounded', context_tokens: 16384 })

test('Article settings match the service cases and every live categorical combination', () => {
  const shared = fixture('article-options')
  for (const item of shared.cases) {
    const result = validateArticleOptions(item.input)
    assert.equal(result.ok, item.accepted, item.id)
    if (result.ok) assert.deepEqual(canonicalArticle(result.value), item.canonical, item.id)
  }
  const factors = Object.entries(shared.inventory.factors) as [string, unknown[]][]
  const inputs = factors.reduce<Record<string, unknown>[]>((rows, [key, choices]) =>
    rows.flatMap(row => choices.map(value => value === null ? row : { ...row, [key]: value })), [{}])
  assert.equal(inputs.length, shared.inventory.verdicts.length)
  inputs.forEach((input, index) => assert.equal(validateArticleOptions({ ...input, context_tokens: shared.inventory.context_tokens }).ok,
    shared.inventory.verdicts[index] === '1', JSON.stringify(input)))
})

test('Article constraints still name the control that refuses an invalid choice', () => {
  for (const [input, path, message] of [
    [{ overlap_passages: 1 }, 'overlap_passages', METHOD_MESSAGES.bounded],
    [{ grouping: 'structural' }, 'grouping', METHOD_MESSAGES.bounded],
    [{ evidence_policy: 'schema' }, 'evidence_policy', METHOD_MESSAGES.schemaPolicy],
    [{ grounding: 'off', grounding_overflow: 'windows' }, 'grounding_overflow', METHOD_MESSAGES.overflow],
  ] as const) {
    const result = validateArticleOptions(input)
    assert.ok(!result.ok && result.issues.some(issue => issue.path === path && issue.message === message))
  }
  assert.equal(validateArticleOptions({ context: 'bounded', context_tokens: 8192 }).ok, true)
  for (const context_tokens of [8191, 8192.5, '12288'])
    assert.equal(validateArticleOptions({ context: 'bounded', context_tokens }).ok, false)
})

test('Article admissions always record and send explicit settings', () => {
  const method = activeMethod(null, {}, 'ARTICLE')
  assert.deepEqual(method.settings, { article: REFERENCE_ARTICLE })
  assert.deepEqual(keiMethodOptions(extractionMethod('ARTICLE', null, method.settings)), {
    strategy: 'article', article: REFERENCE_ARTICLE,
  })
  const explicit = articleSettingsSchema.parse({ context_tokens: 16384 })
  const canonical = canonicalExtractionSettings(extractionSettingsSchema.parse({ article: explicit }))
  assert.deepEqual(canonical, { article: canonicalArticle(explicit) })
  assert.deepEqual(extractionSettingsIssues(canonical), [])
  assert.deepEqual(Object.keys(canonical.article!), ['context', 'context_tokens', 'overlap_passages', 'grounding'])
  assert.deepEqual(activeSettings({ article: explicit }, 'ARTICLE'), { article: { ...canonical.article, reading: 'source_spans', document_overflow: 'batches', batches_version: 2, row_blocks: 'auto', object_batches: 'split' } })
  assert.deepEqual(keiMethodOptions(extractionMethod('ARTICLE', null, { article: explicit })).article, canonical.article)
  const bounded = activeSettings({ article: EXPLORE }, 'ARTICLE')
  assert.ok('article' in bounded && bounded.article.document_overflow === 'batches')
  assert.equal(bounded.article.batches_version, undefined)
  assert.equal(bounded.article.row_blocks, undefined)
  assert.equal(bounded.article.object_batches, 'split')
  assert.equal(canonicalExtractionSettings({ article: REFERENCE_ARTICLE }).article?.document_overflow, undefined)
  assert.equal(canonicalExtractionSettings({ article: REFERENCE_ARTICLE }).article?.batches_version, undefined)
  assert.equal(canonicalExtractionSettings({ article: REFERENCE_ARTICLE }).article?.row_blocks, undefined)
  const boundedFromPin = activeSettings({ article: { ...EXPLORE, batches_version: 2, row_blocks: 'auto' } }, 'ARTICLE')
  assert.ok('article' in boundedFromPin && boundedFromPin.article.batches_version === undefined)
  assert.ok('article' in boundedFromPin && boundedFromPin.article.row_blocks === undefined)
  assert.deepEqual(accountMethod({ extractionModels: {}, extractionSettings: {} }, 'ARTICLE'), method)
  assert.deepEqual(activeSettings(extractionSettingsSchema.parse({ article: REFERENCE_ARTICLE }), 'ARTICLE'), { article: REFERENCE_ARTICLE })
})

test('historical Article selections without row_blocks replay without injecting row_blocks, and experimental flags stay excluded', () => {
  const historicalV2 = {
    context: 'full' as const,
    context_tokens: 12288,
    overlap_passages: 0,
    grounding: 'semantic' as const,
    grounding_overflow: 'windows' as const,
    reading: 'source_spans' as const,
    document_overflow: 'batches' as const,
    batches_version: 2 as const,
  }
  const historicalV1 = {
    context: 'full' as const,
    context_tokens: 12288,
    overlap_passages: 0,
    grounding: 'semantic' as const,
    grounding_overflow: 'windows' as const,
    reading: 'source_spans' as const,
    document_overflow: 'batches' as const,
  }
  const historicalSourceBatch = {
    context: 'full' as const,
    context_tokens: 12288,
    overlap_passages: 0,
    grounding: 'semantic' as const,
    grounding_overflow: 'windows' as const,
    reading: 'source_batch' as const,
    document_overflow: 'batches' as const,
  }
  for (const historical of [historicalV2, historicalV1, historicalSourceBatch]) {
    const stored = storedSettings({ article: historical }, 'ARTICLE')
    assert.deepEqual(stored, { article: historical })
    assert.equal('row_blocks' in stored.article, false)
    assert.equal('object_batches' in stored.article, false)
    const intent = canonicalIntent({ models: null, settings: { article: historical } }, 'ARTICLE')
    assert.deepEqual(intent, { models: null, settings: { article: historical } })
    assert.equal('row_blocks' in (intent!.settings as { article: Record<string, unknown> }).article, false)
    assert.deepEqual(keiMethodOptions(extractionMethod('ARTICLE', null, { article: historical })), {
      strategy: 'article',
      article: historical,
    })
  }
  // Account preferences without row_blocks promote to REFERENCE_ARTICLE (row_blocks: 'auto') on new admissions without migration.
  const savedWithoutRowBlocks = {
    extractionModels: {},
    extractionSettings: {
      article: canonicalArticle({
        context: 'full', context_tokens: 12288, overlap_passages: 0, grounding: 'semantic', grounding_overflow: 'windows',
      }),
    },
  }
  assert.deepEqual(accountMethod(savedWithoutRowBlocks, 'ARTICLE').settings, { article: REFERENCE_ARTICLE })
  for (const [key, value] of [
    ['form_layout', 'spatial'],
    ['field_localization', 'sections'],
    ['allow_partial_localization', true],
    ['reply_budget', 'context'],
  ] as const) {
    assert.equal(validateArticleOptions({ [key]: value }).ok, false, key)
    assert.equal(validateArticleOptions({ [key]: null }).ok, false, `${key}:null`)
  }
})

test('admission checks incomplete and ambiguous saved drafts even with the default reader', () => {
  const title = { id: 'a', name: 'title', type: 'string' }
  const group = { id: 'g', name: 'info', type: 'object', children: [] }
  for (const strategy of ['ARTICLE', 'CATALOG'] as const) {
    const method = activeMethod(null, {}, strategy)
    const admit = (schemaNodes: unknown[]) => refuseUnusableTemplate(method, { recordDescription: 'Report', schemaNodes })
    const item = { ...title, name: '_item_text' }
    const items = [{ ...group, type: 'array', children: [item] }]
    if (strategy === 'CATALOG') assert.throws(() => admit(items), /_item_text/)
    else assert.doesNotThrow(() => admit(items))
    assert.doesNotThrow(() => admit([{ ...group, children: [item] }]))
    assert.throws(() => admit([]), /at least one field/)
    assert.throws(() => admit([title, group]), { code: 'invalid_schema_revision', message: /each group/ })
    assert.throws(() => admit([title, { ...title, name: 'other' }]), /unique/)
    assert.throws(() => admit([title, { ...title, id: 'b' }]), /different name/)
    assert.throws(() => admit([{ ...title, name: '_description' }]), /reserved/)
    assert.doesNotThrow(() => admit([title, { ...group, children: [{ ...title, id: 'b' }] }]))
  }
})

test('only an Article source reader admits a declared calculation', () => {
  const schema = { recordDescription: 'Report', schemaNodes: [
    { id: 'delta', name: 'delta', type: 'integer', evidencePolicy: 'derived', calculation: 'difference' },
  ] }
  const method = activeMethod(null, {}, 'ARTICLE')
  assert.doesNotThrow(() => refuseUnusableTemplate(method, schema))
  if (!('article' in method.settings)) assert.fail('Expected Article settings')
  const legacy = { article: { ...method.settings.article, reading: 'source_batch' as const } }
  assert.doesNotThrow(() => refuseUnusableTemplate({ ...method, settings: legacy }, schema))
  for (const method of [activeMethod(null, {}, 'CATALOG'), activeMethod(null, { article: EXPLORE }, 'ARTICLE')])
    assert.throws(() => refuseUnusableTemplate(method, schema), {
      code: 'invalid_extraction_method', message: /one record per document.*Full source, Plain text and Source labels/,
    })
})

test('retired methods are refused instead of replayed or shown as not recorded', () => {
  for (const defaults of [1, 2, 3, 4, 6, 7, 8, 9]) {
    assert.equal(canonicalIntent({ models: null, settings: { unified: { defaults } } }, 'CATALOG'), null)
    assert.throws(() => storedSettings({ unified: { defaults } }, 'CATALOG'), /invalid/i)
  }
  assert.equal(canonicalIntent({ models: null, settings: { article: null } }, 'ARTICLE'), null)
  assert.throws(() => storedSettings(null, 'ARTICLE'), /invalid/i)
  assert.throws(() => storedSettings({ article: null }, 'ARTICLE'), /invalid/i)
  for (const key of ['identity', 'identity_fields', 'prompt', 'selection', 'grounding_schedule', 'grounding_routing'])
    assert.equal(validateArticleOptions({ [key]: null }).ok, false, key)
})

test('the unified Catalog defaults and option bounds are the service\'s', () => {
  const shared = fixture('unified-catalog-options') as { defaults: Record<string, unknown>; valid: unknown[]; invalid: unknown[] }
  assert.deepEqual(shared.defaults, UNIFIED_CATALOG_DEFAULTS)
  for (const options of shared.valid) assert.deepEqual(unifiedCatalogSettingsSchema.parse(options), options)
  for (const version of Object.keys(UNIFIED_CATALOG_DEFAULTS).map(Number))
    assert.equal(unifiedCatalogSettingsSchema.safeParse({ defaults: version }).success, true, `defaults ${version}`)
  for (const options of shared.invalid)
    assert.equal(unifiedCatalogSettingsSchema.safeParse(options).success, false, JSON.stringify(options))
})

test('a Catalog Extraction pins the unified method', () => {
  const account = (catalog: unknown) => ({ extractionModels: {}, extractionSettings: { catalog } })
  const saved: ExtractionSettings = { catalog: { unified: { overlap: 0, headings: false } } }
  const method = activeMethod({ fields: 'nuextract' }, saved, 'CATALOG')
  assert.deepEqual(method.settings, { unified: { defaults: 12, overlap: 0, headings: false, entry_version: 13, document_links: 'lexical' } })
  assert.deepEqual(keiMethodOptions(extractionMethod('CATALOG', method.models, method.settings)), {
    strategy: 'catalog', models: { fields: 'nuextract' }, unified: { defaults: 12, overlap: 0, headings: false, entry_version: 13, document_links: 'lexical' },
  })
  assert.deepEqual(activeSettings(saved, 'ARTICLE'), { article: REFERENCE_ARTICLE })
  assert.deepEqual(canonicalIntent({ models: null, settings: { unified: { headings: false, defaults: 12 } } }, 'CATALOG'),
    { models: null, settings: { unified: { defaults: 12, headings: false } } })
  assert.equal(canonicalIntent({ models: null, settings: { unified: { defaults: 12 } } }, 'ARTICLE'), null)
  assert.deepEqual(storedSettings({ unified: { defaults: 12 } }, 'CATALOG'), { unified: { defaults: 12 } })
  const applied = canonicalExtractionSettings({ catalog: { unified: { overlap: 2 } } })
  assert.deepEqual(accountMethod(account(applied.catalog), 'CATALOG').settings, { unified: { defaults: 12, overlap: 2, entry_version: 13, document_links: 'lexical' } })
  // The retired verification switch is refused wherever it is read: saved preference, submitted or admitted method.
  for (const verification of [true, false]) {
    assert.throws(() => accountMethod(account({ unified: { verification, overlap: 0 } }), 'CATALOG'),
      (error: unknown) => error instanceof ExtractionError && error.code === 'invalid_model_config')
    assert.equal(canonicalIntent({ models: null, settings: { unified: { defaults: 12, verification } } }, 'CATALOG'), null)
    assert.throws(() => storedSettings({ unified: { defaults: 12, verification } }, 'CATALOG'), ExtractionError)
  }
  assert.deepEqual(canonicalExtractionSettings({ catalog: { unified: {} } }), {})
  assert.equal(extractionSettingsSchema.safeParse({ catalog: { unified: { input_tokens: 100 } } }).success, false)
})

test('heading candidate overrides survive saved settings and pinned methods', () => {
  const settings: ExtractionSettings = { catalog: { unified: { candidates: 8, headings: true } } }
  assert.deepEqual(canonicalExtractionSettings(settings), settings)
  const pinned = { unified: { defaults: 12 as const, candidates: 8, headings: true } }
  assert.deepEqual(storedSettings(pinned, 'CATALOG'), pinned)
  assert.deepEqual(keiMethodOptions(extractionMethod('CATALOG', null, pinned)), {
    strategy: 'catalog', ...pinned,
  })
  assert.deepEqual(canonicalIntent({ models: null, settings: pinned }, 'CATALOG'), { models: null, settings: pinned })
})


test('Catalog always pins unified defaults and refuses retired methods and preferences', () => {
  assert.deepEqual(activeMethod(null, {}, 'CATALOG'), { models: null, settings: { unified: { defaults: 12, entry_version: 13, document_links: 'lexical' } } })
  assert.deepEqual(accountMethod(null, 'CATALOG'), activeMethod(null, {}, 'CATALOG'))
  for (const settings of [{ generic: null }, { recipe: null }]) {
    assert.equal(canonicalIntent({ models: null, settings }, 'CATALOG'), null)
    assert.throws(() => storedSettings(settings, 'CATALOG'), ExtractionError)
    assert.throws(() => accountMethod({ extractionModels: {}, extractionSettings: { catalog: settings } }, 'CATALOG'), ExtractionError)
  }
  assert.throws(() => keiMethodOptions(extractionMethod('CATALOG', null, null)), ExtractionError)
  const method = activeMethod(null, { article: EXPLORE, catalog: { unified: { headings: true, overlap: 0 } } }, 'CATALOG')
  assert.deepEqual(method.settings, { unified: { defaults: UNIFIED_CATALOG_DEFAULTS_VERSION, overlap: 0, headings: true, entry_version: 13, document_links: 'lexical' } })
  assert.deepEqual(keiMethodOptions(extractionMethod('CATALOG', null, method.settings)), { strategy: 'catalog', ...method.settings })
  assert.ok(gliformerIssues({ models: { fields: 'gliformer' }, settings: method.settings }, []).includes('headings must be Auto or off'))
  assert.equal(canonicalIntent(method, 'ARTICLE'), null)
  const reordered = { catalog: { unified: { headings: true, overlap: 0 } } }
  assert.equal(JSON.stringify(canonicalExtractionSettings(reordered)), JSON.stringify(canonicalExtractionSettings({ catalog: { unified: { overlap: 0, headings: true } } })))
})
