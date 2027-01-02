import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activeSettings, articleSettingsSchema, canonicalArticle, REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { buildValidatedOptions, supportedOptions } from '../src/engine.ts'

const defaults = { strategy: 'article', article: REFERENCE_ARTICLE }
for (const options of [
  { context: 'bounded', context_tokens: 8192, overlap_passages: 2, grouping: 'structural' },
  { rendering: 'structured' }, { grounding: 'off' },
  { grounding: 'quoted', evidence_policy: 'schema' },
  { grounding: 'spans', evidence_policy: 'schema', grounding_overflow: 'windows' },
]) {
  test('Article admission and Change inputs match the Web reader for ' + JSON.stringify(options), () => {
    const article = articleSettingsSchema.parse(options)
    const web = activeSettings({ article }, 'ARTICLE')
    const expected = { strategy: 'article', ...web }
    const original = buildValidatedOptions('ARTICLE', undefined, web, null)
    assert.deepEqual(original, expected)
    const changed = buildValidatedOptions('ARTICLE', defaults, { article }, null)
    assert.deepEqual(expected, { strategy: 'article', reader: 'vision-v1' })
    assert.deepEqual(changed, { strategy: 'article', article: canonicalArticle({
      ...article, document_overflow: 'batches', object_batches: REFERENCE_ARTICLE.object_batches,
    }) })
    assert.ok(supportedOptions('ARTICLE', changed))
    for (const invalid of [{ reading: 'source_spans' }, { row_blocks: 'auto' }, { batches_version: 2 }]) {
      assert.ok(!supportedOptions('ARTICLE', { ...changed, article: { ...changed.article, ...invalid } }))
    }
    const restored = buildValidatedOptions('ARTICLE', changed, { article: REFERENCE_ARTICLE }, null)
    assert.deepEqual(restored, defaults)
  })
}
