import assert from 'node:assert/strict'
import test from 'node:test'
import { collectDynamicJsonStrings, collectSchemaDefinitionStrings, collectValueStrings } from '../src/screening-strings.ts'

test('dynamic chat keys are screened, fixed guidance keys are skipped and cycles terminate', () => {
  const item: Record<string, unknown> = { heading: ['first', 0, 'second'] }
  item.self = item
  const values: string[] = [], dynamic: string[] = []
  collectValueStrings(item, values)
  collectDynamicJsonStrings(item, dynamic)
  assert.deepEqual(values, ['first', 'second'])
  assert.deepEqual(dynamic, ['heading', 'first', 'second', 'self'])
})

test('screening covers researcher text in nested fields before and after schema validation', () => {
  const output: string[] = []
  collectSchemaDefinitionStrings({
    recordDescription: 'Books',
    schemaNodes: [{
      name: 'Group', children: [
        { id: 'key', name: 'Edition', type: 'string', description: 'Label', allowedValues: ['First', 'Second'] },
        'malformed',
      ],
    }],
  }, output)
  assert.deepEqual(output, ['Books', 'Group', 'key', 'Edition', 'Label', 'First', 'Second', 'malformed'])
})
