import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { stableJson as dbStableJson } from 'db'
import { fieldMeaning, modelDigest, stableJson } from './durable-feedback.js'
import { canonicalIntent } from './extraction-method.js'
import { schemaNodeSchema } from './schema.js'

type CanonicalCase = { input: unknown; canonical: string; sha256: string }
const fixtures: {
  canonical: Record<string, CanonicalCase>
  fieldMeaning: Record<string, { nodes: unknown[]; sha256: string }>
} = JSON.parse(readFileSync(new URL('../../contracts-fixtures/canonical.json', import.meta.url), 'utf8'))

function assertCanonical(text: string, expected: CanonicalCase) {
  const bytes = Buffer.from(text, 'utf8')
  assert.deepEqual(bytes, Buffer.from(expected.canonical, 'utf8'))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256)
}

// Pin the observed spelling before marking parity TODO. A *different* divergence still fails the suite.
const stableDivergences: Record<string, [text: string, reason: string]> = {
  'astral and BMP keys': ['{"\u{10000}":1,"\ue000":2}', 'localeCompare orders these keys differently from Python code points'],
  'case-sensitive keys': ['{"a":1,"Z":2}', 'localeCompare orders a before Z'],
  'canonically equivalent keys': ['{"é":1,"e\u0301":2}', 'localeCompare ties these distinct keys and keeps insertion order'],
  'integral float': ['1', 'JSON.parse and stringify lose the distinction between 1.0 and 1'],
  'negative zero': ['0', 'JSON.stringify drops the sign and fractional part'],
  'fixed or exponential (large)': ['100000000000000000000', 'JS prints 1e20 in fixed notation'],
  'fixed or exponential (small)': ['0.000001', 'JS prints 1e-6 in fixed notation'],
  'exponent padding': ['1e-7', 'JS omits the leading zero on a single-digit exponent'],
  'rounded integer': ['9007199254740992', 'JSON.parse rounds this integer to binary64'],
  'integer at exponential threshold': ['1e+21', 'JS prints the large integer in exponential notation'],
  'integer beyond binary64 range': ['null', 'JSON.parse overflows to Infinity, which JSON.stringify emits as null'],
}

for (const [name, expected] of Object.entries(fixtures.canonical)) {
  test(`stableJson — ${name}`, t => {
    const actual = stableJson(expected.input)
    assert.equal(actual, dbStableJson(expected.input))
    const known = stableDivergences[name]
    if (known) {
      assert.equal(actual, known[0])
      assert.notEqual(actual, expected.canonical)
      t.todo(known[1])
      return
    }
    assertCanonical(actual, expected)
  })
}

for (const [name, expected] of Object.entries(fixtures.fieldMeaning)) {
  test(`fieldMeaning — ${name}`, t => {
    for (const raw of expected.nodes) {
      const actual = fieldMeaning(schemaNodeSchema.parse(raw))
      if (name === 'duplicate sibling ids') {
        assert.equal(actual, 'fa010aae0ec9c555400a5f86e402cf99b681060f42dab051286d314d9ee76822')
        assert.notEqual(actual, expected.sha256)
        t.todo('Equal child IDs keep input order in Studio. Python breaks ties by the child digest.')
      } else {
        assert.equal(actual, expected.sha256)
      }
    }
  })
}

test('modelDigest hashes the saved selection, schema node and model value', () => {
  const expected = fixtures.canonical['model digest']
  assert.ok(Array.isArray(expected.input))
  const [selectionId, raw, modelValue] = expected.input
  const node = schemaNodeSchema.parse(raw)
  assert.equal(modelDigest({
    id: 'value', recordId: 'row', fieldId: node.id, path: [node.name], selectionId,
    schemaRevisionId: selectionId, node, modelValue, grounding: 'ungrounded', processing: 'saved',
    evidence: [], lineage: [],
  }), expected.sha256)
})

// The two admission hashes use built-in JSON.stringify on restricted tuples. Batch admission
// first puts the method in its production option order. Reprocessing admits only UUIDs and a layout.
for (const name of ['reprocess pages', 'reprocess spreads']) {
  test(`JSON.stringify — ${name}`, () => {
    const expected = fixtures.canonical[name]
    assertCanonical(JSON.stringify(expected.input), expected)
  })
}

for (const name of ['batch default', 'batch override', 'batch article']) {
  test(`JSON.stringify — ${name}`, t => {
    const expected = fixtures.canonical[name]
    assert.ok(Array.isArray(expected.input))
    const [protocol, project, revision, strategy, documents, method] = expected.input
    const admitted = canonicalIntent(method, strategy)
    assert.ok(admitted)
    const actual = JSON.stringify([protocol, project, revision, strategy, documents, admitted])
    if (name === 'batch default') {
      assertCanonical(actual, expected)
    } else {
      assert.equal(actual, JSON.stringify(expected.input))
      assert.notEqual(actual, expected.canonical)
      t.todo('Batch admission preserves method option order, while Python sorts keys by code point.')
    }
  })
}
