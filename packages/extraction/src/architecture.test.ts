import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

/** The serving boundary's invariants, checked at this package's source; an independent review covers the rest. */
const SOURCE = fileURLToPath(new URL('.', import.meta.url))
const read = (name: string) => readFileSync(`${SOURCE}${name}`, 'utf8')
const serving = readdirSync(SOURCE).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
/** Every module specifier: `… from '…'` (single- or multi-line), `import('…')` and bare `import '…'`. */
const importsOf = (name: string) =>
  [...read(name).matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)

test('serving code imports no experiment, validation report or Studio code', () => {
  for (const name of serving)
    for (const specifier of importsOf(name))
      assert.doesNotMatch(specifier, /experiments|docs\/validation|apps\//, `${name} imports ${specifier}`)
})

test('execution reads the admitted method only: nothing on the durable execution path touches the account configuration', () => {
  for (const name of ['workflows.ts', 'workflow-steps.ts', 'durable-repository.ts', 'durable-feedback.ts', 'durable-review.ts', 'kei-evidence.ts', 'kei-handoff.ts'])
    for (const account of ['lockModelConfiguration', 'ModelConfiguration', 'accountMethod', 'createModelConfigurationStore'])
      assert.ok(!read(name).includes(account), `${name} mentions ${account}`)
})

test('the method contract stays browser-safe and holds no extraction algorithm', () => {
  assert.deepEqual(importsOf('extraction-method.ts').sort(), ['./errors.js', './types.js', 'zod'])
  assert.deepEqual(importsOf('gliformer-compatibility.ts').sort(), ['./errors.js', './extraction-method.js', './schema.js'])
})

const runtimeImportsOf = (name: string) =>
  [...read(name).matchAll(/^(?!\s*(?:import|export)\s+type\b).*(?:\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"])/gm)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)

test('shared browser/desktop subpaths pull no db, pg, dbos or forbidden runtime dependencies', () => {
  const roots = [
    'conversion-estimate.ts',
    'gliformer-compatibility.ts',
    'kei-evidence.ts',
    'durable-feedback.ts',
    'durable-review.ts',
    'batch.ts',
    'stable-json.ts',
    'parsed-document.ts',
    'durable-types.ts',
    'durable-contract.ts',
    'schema.ts',
    'table-cell-review.ts',
    'value-disagreement.ts',
    'allowed-values.ts',
  ]
  const visited = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const file = queue.shift()!
    if (visited.has(file)) continue
    visited.add(file)
    for (const specifier of runtimeImportsOf(file)) {
      assert.doesNotMatch(
        specifier,
        /^(db|pg|@dbos-inc\/|ai|exceljs|saxes|xstate)/,
        `${file} must not have runtime import ${specifier}`,
      )
      if (specifier.startsWith('./') && specifier.endsWith('.js')) {
        queue.push(specifier.slice(2, -3) + '.ts')
      }
    }
  }
})
