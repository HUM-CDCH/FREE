import assert from 'node:assert/strict'
import test from 'node:test'
import { RECORD_IDENTITY_FIELD_TYPES, parseBatchSuggestionDefinition, parseSchemaDefinition, recordIdentityNode, templateToSchemaDefinition, type SchemaNode } from './schema.js'

const definition = (schemaNodes: SchemaNode[]) => ({ recordDescription: 'One record.', schemaNodes })
const scalar = (name: string): SchemaNode => ({ id: name, name, type: 'string' })

test('only an array can explicitly request unique Article items', () => {
  const list = { id: 'list', name: 'cities', type: 'array', itemType: 'string', uniqueItems: true } as const
  assert.deepEqual(parseSchemaDefinition(definition([list])), definition([list]))
  const nested: SchemaNode = { id: 'group', name: 'group', type: 'array', children: [list], uniqueItems: true }
  assert.deepEqual(parseSchemaDefinition(definition([nested])), definition([nested]))
  for (const uniqueItems of [false, null, 1, 'true'])
    assert.throws(() => parseSchemaDefinition({ ...definition([]), schemaNodes: [{ ...list, uniqueItems }] }))
  assert.throws(() => parseSchemaDefinition(definition([{ ...scalar('name'), uniqueItems: true }])))
})

test('calculations require a derived numeric record field and preserve their declared operation', () => {
  const valid = { id: 'net', name: 'net', type: 'number', evidencePolicy: 'derived', calculation: 'difference' } as const
  assert.deepEqual(parseSchemaDefinition(definition([valid])).schemaNodes, [valid])
  for (const changes of [{ calculation: null }, { calculation: 'count' }, { type: 'string' },
    { evidencePolicy: 'quoted' }, { valueSource: 'document' }])
    assert.throws(() => parseSchemaDefinition({ ...definition([valid]), schemaNodes: [{ ...valid, ...changes }] }))
  assert.throws(() => parseSchemaDefinition(definition([{ id: 'm', name: 'metadata', type: 'object',
    valueSource: 'document', children: [valid] }])))
})

test('batch suggestions accept every field name ordinary schema validation accepts', () => {
  for (const name of ['page', 'pages', 'evidence', 'Evidence', 'snippet', 'bbox', 'fuzzyMatches', 'occurrence_id', '_catalogue_id', 'internal', '頁']) {
    const nested = definition([
      scalar(name),
      { id: 'group', name: 'group', type: 'object', children: [{ ...scalar(name), id: `${name}-nested` }] },
    ])
    assert.deepEqual(parseSchemaDefinition(nested), nested, `ordinary validation rejects ${name}`)
    assert.deepEqual(parseBatchSuggestionDefinition(nested), nested, `batch validation rejects ${name}`)
  }
})

test('batch suggestions still reject repeated sibling names at every depth', () => {
  assert.throws(
    () => parseBatchSuggestionDefinition(definition([scalar('title'), { ...scalar('title'), id: 'again' }])),
    /cannot repeat field name title/,
  )
  assert.throws(
    () => parseBatchSuggestionDefinition(definition([
      { id: 'group', name: 'group', type: 'object', children: [scalar('page'), { ...scalar('page'), id: 'again' }] },
    ])),
    /cannot repeat field name page/,
  )
})

test('batch suggestions keep the ordinary shape checks', () => {
  assert.throws(() => parseBatchSuggestionDefinition(definition([{ ...scalar('title'), name: '  ' }])))
  assert.throws(() => parseBatchSuggestionDefinition({ recordDescription: '', schemaNodes: [scalar('title')] }))
})

test('a suggested template takes its notes onto the scalar fields their exact paths name, and ignores the rest', () => {
  const parsed = templateToSchemaDefinition(
    { _description: 'One entry.', title: 'string', status: ['open', 'closed'], refs: ['string'], items: [{ _description: 'One item.', name: 'string' }] },
    [
      { path: ['title'], description: ' The entry heading. ' },
      { path: ['status'], description: 'Whether the entry is open.' },
      { path: ['refs'], description: 'Each cited work.' },
      { path: ['items', 'name'], description: 'The item name.' },
      { path: ['items'], description: 'A group keeps its own _description.' },
      { path: ['missing'], description: 'No such field.' },
      { path: ['name'], description: 'Not the nested name.' },
    ],
  )
  const notes = (nodes: readonly SchemaNode[]): unknown[] =>
    nodes.map((node) => [node.name, node.description, node.descriptionSource, ...(node.children ? [notes(node.children)] : [])])
  const reloaded = parseSchemaDefinition(JSON.parse(JSON.stringify(parsed)))
  assert.deepEqual(notes(reloaded.schemaNodes), [
    ['title', 'The entry heading.', 'suggested'],
    ['status', 'Whether the entry is open.', 'suggested'],
    ['refs', 'Each cited work.', 'suggested'],
    ['items', 'One item.', 'suggested', [['name', 'The item name.', 'suggested']]],
  ])
})

test('recordIdentity validates allowed scalar types, uniqueness, top-level placement, and incompatibility with valueSource', () => {
  for (const type of RECORD_IDENTITY_FIELD_TYPES) {
    const parsed = parseSchemaDefinition(definition([{ id: 'rid', name: 'record_id', type, recordIdentity: true }]))
    assert.equal(recordIdentityNode(parsed.schemaNodes)?.id, 'rid')
  }
  assert.equal(recordIdentityNode([scalar('title')]), null)
  assert.throws(() => parseSchemaDefinition(definition([{ id: 'b', name: 'flag', type: 'boolean', recordIdentity: true } as unknown as SchemaNode])), /verbatim-string/)
  assert.throws(() => parseSchemaDefinition(definition([{ id: 'o', name: 'grp', type: 'object', recordIdentity: true, children: [] } as unknown as SchemaNode])), /verbatim-string/)
  assert.throws(() => parseSchemaDefinition(definition([{ id: 'a', name: 'arr', type: 'array', itemType: 'string', recordIdentity: true } as unknown as SchemaNode])), /verbatim-string/)
  assert.throws(() => parseSchemaDefinition(definition([{ id: 'n', name: 'bad', type: 'string', recordIdentity: false } as unknown as SchemaNode])))
  assert.throws(() => parseSchemaDefinition(definition([{ id: 's', name: 'src', type: 'string', valueSource: 'document', recordIdentity: true }])), /valueSource/)
  assert.throws(() => parseSchemaDefinition(definition([
    { id: 'g', name: 'group', type: 'object', children: [{ id: 'c', name: 'child_id', type: 'string', recordIdentity: true }] },
  ])), /top-level/)
  assert.throws(() => parseSchemaDefinition(definition([
    { id: 'r1', name: 'first_id', type: 'string', recordIdentity: true },
    { id: 'r2', name: 'second_id', type: 'string', recordIdentity: true },
  ])), /at most one/)
})
