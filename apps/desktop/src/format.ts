import { isRecord } from 'extraction/schema'

type Schema = Record<string, unknown>
const keywords = new Set([
  'type', 'title', 'description', 'properties', 'required', 'additionalProperties', 'anyOf', 'items', 'prefixItems',
  'minItems', 'maxItems', 'const', 'enum', 'pattern', 'format', 'minLength', 'maxLength', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
])

function invalid(): never { throw Error('incompatible_schema') }

function constrain(node: Schema) {
  if (Object.keys(node).some(k => !keywords.has(k))) invalid()
  if ('const' in node) {
    if ('enum' in node) invalid()
    node.enum = [node.const]
    delete node.const
  }
  if ('enum' in node) {
    const values = node.enum
    if (!Array.isArray(values) || !values.length) invalid()
    const base = values.find(v => v !== null)
    const type = base === undefined ? 'null' : typeof base
    if (!['null', 'string', 'number', 'boolean'].includes(type) ||
        values.some(v => v !== null && (typeof v !== type || (type === 'number' && !Number.isFinite(v))))) invalid()
    if (!('type' in node)) node.type = values.includes(null) && type !== 'null' ? [type, 'null'] : type
  }
  const { type, properties, required, prefixItems: prefix, anyOf } = node
  if ('anyOf' in node && (!Array.isArray(anyOf) || !anyOf.length)) invalid()
  if (anyOf && !('type' in node)) {
    if (Object.keys(node).some(k => !['anyOf', 'title', 'description'].includes(k))) invalid()
    return
  }
  const types = Array.isArray(type) ? type : [type]
  if (!types.length || types.some(t => !['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(t))) invalid()
  if (Array.isArray(node.enum) && node.enum.some(v =>
    !types.includes(v === null ? 'null' : typeof v) && !(types.includes('integer') && Number.isInteger(v)))) invalid()
  if (types.includes('object')) {
    if (!isRecord(properties) || node.additionalProperties !== false || !Array.isArray(required) ||
        required.length !== Object.keys(properties).length || new Set(required).size !== required.length ||
        required.some(k => typeof k !== 'string' || !Object.hasOwn(properties, k))) invalid()
  } else if ('properties' in node || 'required' in node || 'additionalProperties' in node) invalid()
  if ('prefixItems' in node) {
    if (!types.includes('array') || !Array.isArray(prefix) || !prefix.length || node.items !== false) invalid()
    const { minItems: min = 0, maxItems: max = prefix.length } = node
    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) ||
        min < 0 || min > Math.min(max, prefix.length)) invalid()
    node.maxItems = Math.min(max, prefix.length)
    // Discovery admits any string or null at one position. Its union covers the label enums too.
    // Python rechecks positions against the unmodified tuple after decoding.
    const stringOrNull = prefix.find(p => Object.keys(p).length === 1 && Array.isArray(p.type) &&
      p.type.length === 2 && p.type.includes('string') && p.type.includes('null'))
    node.items = stringOrNull && prefix.every(p => p === stringOrNull || p.type === 'string') ? stringOrNull : { anyOf: prefix }
    delete node.prefixItems
  }
  if (types.includes('array') ? !isRecord(node.items) : 'items' in node) invalid()
}

/** Mirrors kei_exp.kie.extract.llm.nuextract_template before format() strips FREE annotations. */
export function nuextractTemplate(schema: unknown): unknown {
  if (!isRecord(schema)) invalid()
  if ('enum' in schema) {
    if (!Array.isArray(schema.enum)) invalid()
    const values = schema.enum.filter(value => value !== null)
    if (values.length < 2 || values.some(value => typeof value !== 'string')) invalid()
    return values
  }
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(type => type !== 'null')
  if (types.length !== 1) invalid()
  const [type] = types
  if (type === 'object') {
    if (!isRecord(schema.properties)) invalid()
    return Object.fromEntries(Object.entries(schema.properties).map(([name, field]) => [name, nuextractTemplate(field)]))
  }
  if (type === 'array') return [nuextractTemplate(schema.items)]
  const scalar = schema['x-free-type'] ?? (type === 'string' ? 'verbatim-string' : type)
  if (scalar === 'date') return 'verbatim-string'
  if (typeof scalar !== 'string' || !['verbatim-string', 'string', 'integer', 'number', 'boolean'].includes(scalar)) invalid()
  return scalar
}

// Only walk schema positions. Property names and literal values are researcher data.
export function format(schema: Schema, strict = false): Schema {
  function visit(value: unknown): unknown {
    if (!isRecord(value)) {
      if (strict) invalid()
      return structuredClone(value)
    }
    const node = { ...value }
    delete node['x-free-type']
    delete node['x-free-hidden']
    for (const [k, child] of Object.entries(node)) {
      if (['properties', '$defs', 'patternProperties', 'dependentSchemas'].includes(k) && isRecord(child))
        node[k] = Object.fromEntries(Object.entries(child).map(([field, sub]) => [field, visit(sub)]))
      else if (['anyOf', 'prefixItems', 'allOf', 'oneOf'].includes(k) && Array.isArray(child)) node[k] = child.map(visit)
      else if (['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else'].includes(k) && isRecord(child))
        node[k] = visit(child)
      else if (typeof child === 'object' && child !== null) node[k] = structuredClone(child)
    }
    if (strict) constrain(node)
    return node
  }
  return visit(schema) as Schema
}
