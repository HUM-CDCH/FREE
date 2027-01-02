import { refuseUnusableTemplate } from './calculation-compatibility.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  accountMethod, activeMethod, activeSettings, articleSettingsSchema, canonicalArticle, canonicalExtractionSettings,
  canonicalIntent, extractionMethod, type ExtractionSettings, extractionSettingsIssues, extractionSettingsSchema,
  keiMethodOptions, METHOD_MESSAGES, REFERENCE_ARTICLE,
  storedSettings, unifiedCatalogSettingsSchema, UNIFIED_CATALOG_DEFAULTS,
  UNIFIED_CATALOG_DEFAULTS_VERSION, validateArticleOptions,
} from './extraction-method.js'
import { gliformerIssues, refuseIncompatibleGliformer } from './gliformer-compatibility.js'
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

test('new Article and Catalog selections record the same PDF reader independently of retired preferences', () => {
  const saved = canonicalExtractionSettings({ article: EXPLORE, catalog: { unified: { headings: true } } })
  for (const strategy of ['ARTICLE', 'CATALOG'] as const) {
    const method = activeMethod({ fields: 'instruct' }, saved, strategy)
    assert.deepEqual(method.settings, { reader: 'vision-v1' })
    assert.deepEqual(activeSettings({}, strategy), method.settings)
    assert.deepEqual(keiMethodOptions(extractionMethod(strategy, method.models, method.settings)), {
      strategy: strategy.toLowerCase(), models: { fields: 'instruct' }, reader: 'vision-v1',
    })
    assert.deepEqual(accountMethod({ extractionModels: method.models, extractionSettings: saved }, strategy), method)
    assert.deepEqual(canonicalIntent(method, strategy), method)
    assert.deepEqual(storedSettings(method.settings, strategy), method.settings)
    for (const settings of [{ vision: true }, { reader: 'vision-v2' }, { ...method.settings, article: EXPLORE }])
      assert.equal(canonicalIntent({ ...method, settings }, strategy), null)
    for (const fields of ['nuextract', 'gliformer'])
      assert.throws(() => refuseIncompatibleGliformer({ ...method, models: { fields } }, {}), /image-capable/)
  }
  assert.deepEqual(keiMethodOptions(extractionMethod('ARTICLE', null, { article: EXPLORE })).article, canonicalArticle(EXPLORE))
  assert.equal(canonicalExtractionSettings({ article: REFERENCE_ARTICLE }).article?.document_overflow, undefined)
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
  // The account remains readable without importing its former text method into a new selection.
  const savedWithoutRowBlocks = {
    extractionModels: {},
    extractionSettings: {
      article: canonicalArticle({
        context: 'full', context_tokens: 12288, overlap_passages: 0, grounding: 'semantic', grounding_overflow: 'windows',
      }),
    },
  }
  assert.deepEqual(accountMethod(savedWithoutRowBlocks, 'ARTICLE').settings, { reader: 'vision-v1' })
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
    const admit = (schemaNodes: unknown[]) => refuseUnusableTemplate(method, { recordDescription: 'Report', schemaNodes }, strategy)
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
  assert.doesNotThrow(() => refuseUnusableTemplate(activeMethod(null, {}, 'ARTICLE'), schema, 'ARTICLE'))
  assert.throws(() => refuseUnusableTemplate(activeMethod(null, {}, 'CATALOG'), schema, 'CATALOG'), /one record per document|calculation/i)
  assert.throws(() => refuseUnusableTemplate({ models: null, settings: { article: EXPLORE } }, schema), /one record per document|calculation/i)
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

test('Catalog still decodes historical settings but does not apply them to new PDFs', () => {
  const account = (catalog: unknown) => ({ extractionModels: {}, extractionSettings: { catalog } })
  assert.deepEqual(canonicalIntent({ models: null, settings: { unified: { headings: false, defaults: 12 } } }, 'CATALOG'),
    { models: null, settings: { unified: { defaults: 12, headings: false } } })
  assert.equal(canonicalIntent({ models: null, settings: { unified: { defaults: 12 } } }, 'ARTICLE'), null)
  assert.deepEqual(storedSettings({ unified: { defaults: 12 } }, 'CATALOG'), { unified: { defaults: 12 } })
  const applied = canonicalExtractionSettings({ catalog: { unified: { overlap: 2 } } })
  assert.deepEqual(accountMethod(account(applied.catalog), 'CATALOG').settings, { reader: 'vision-v1' })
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


test('Catalog pins the PDF reader and refuses retired methods and preferences', () => {
  assert.deepEqual(activeMethod(null, {}, 'CATALOG'), { models: null, settings: { reader: 'vision-v1' } })
  assert.deepEqual(accountMethod(null, 'CATALOG'), activeMethod(null, {}, 'CATALOG'))
  for (const settings of [{ generic: null }, { recipe: null }]) {
    assert.equal(canonicalIntent({ models: null, settings }, 'CATALOG'), null)
    assert.throws(() => storedSettings(settings, 'CATALOG'), ExtractionError)
    assert.throws(() => accountMethod({ extractionModels: {}, extractionSettings: { catalog: settings } }, 'CATALOG'), ExtractionError)
  }
  assert.throws(() => keiMethodOptions(extractionMethod('CATALOG', null, null)), ExtractionError)
  const method = activeMethod(null, { article: EXPLORE, catalog: { unified: { headings: true, overlap: 0 } } }, 'CATALOG')
  assert.deepEqual(method.settings, { reader: 'vision-v1' })
  const historical = { unified: { defaults: UNIFIED_CATALOG_DEFAULTS_VERSION, overlap: 0, headings: true } }
  assert.ok(gliformerIssues({ models: { fields: 'gliformer' }, settings: historical }, []).includes('headings must be Auto or off'))
  assert.equal(canonicalIntent({ ...method, settings: historical }, 'ARTICLE'), null)
  const reordered = { catalog: { unified: { headings: true, overlap: 0 } } }
  assert.equal(JSON.stringify(canonicalExtractionSettings(reordered)), JSON.stringify(canonicalExtractionSettings({ catalog: { unified: { overlap: 0, headings: true } } })))
})
