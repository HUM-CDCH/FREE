import { z } from 'zod'
import {
  isAllowedValues,
  isScalarFieldType,
  NON_STRING_SCALAR_FIELD_TYPES,
  SCALAR_FIELD_TYPES,
  type ScalarFieldType,
} from './allowed-values.js'
import type { ExtractionStrategy } from './types.js'

type SchemaNodeBase = {
  id: string
  name: string
  description?: string
  descriptionSource?: 'suggested'
  valueSource?: ValueSource
  evidencePolicy?: EvidencePolicy
  calculation?: 'sum' | 'difference' | 'product' | 'ratio'
  recordIdentity?: true
  uniqueItems?: true
}

export type ValueSource = 'document' | 'source-filename'
export type EvidencePolicy = 'quoted' | 'derived' | 'unverified'
export const RECORD_IDENTITY_FIELD_TYPES = ['verbatim-string', 'string', 'integer', 'number', 'date'] as const
export type RecordIdentityFieldType = (typeof RECORD_IDENTITY_FIELD_TYPES)[number]

export const isRecordIdentityFieldType = (type: SchemaNode['type']): type is RecordIdentityFieldType =>
  (RECORD_IDENTITY_FIELD_TYPES as readonly string[]).includes(type)

export const recordIdentityNode = (nodes: readonly SchemaNode[]): SchemaNode | null =>
  nodes.find((node) => node.recordIdentity === true) ?? null

export type SchemaNode =
  | (SchemaNodeBase & { type: 'string'; allowedValues?: string[]; itemType?: never; children?: never })
  | (SchemaNodeBase & { type: Exclude<ScalarFieldType, 'string'>; allowedValues?: never; itemType?: never; children?: never })
  | (SchemaNodeBase & { type: 'array'; itemType: ScalarFieldType; allowedValues?: never; children?: never })
  | (SchemaNodeBase & { type: 'object' | 'array'; children: SchemaNode[]; allowedValues?: never; itemType?: never })

const schemaNodeBaseShape = {
  id: z.string().min(1),
  name: z.string().trim().min(1),
  description: z.string().min(1).optional(),
  descriptionSource: z.literal('suggested').optional(),
  valueSource: z.enum(['document', 'source-filename']).optional(),
  evidencePolicy: z.enum(['quoted', 'derived', 'unverified']).optional(),
  calculation: z.enum(['sum', 'difference', 'product', 'ratio']).optional(),
  recordIdentity: z.literal(true).optional(),
  uniqueItems: z.literal(true).optional(),
}

export const schemaNodeSchema: z.ZodType<SchemaNode> = z.lazy(() =>
  z.union([
    z
      .object({
        ...schemaNodeBaseShape,
        type: z.literal('string'),
        allowedValues: z
          .array(z.string())
          .refine(isAllowedValues)
          .optional(),
      })
      .strict(),
    z
      .object({
        ...schemaNodeBaseShape,
        type: z.enum(NON_STRING_SCALAR_FIELD_TYPES),
      })
      .strict(),
    z
      .object({
        ...schemaNodeBaseShape,
        type: z.literal('array'),
        itemType: z.enum(SCALAR_FIELD_TYPES),
      })
      .strict(),
    z
      .object({
        ...schemaNodeBaseShape,
        type: z.enum(['object', 'array']),
        children: z.array(schemaNodeSchema),
      })
      .strict(),
  ]).refine(node => !node.uniqueItems || node.type === 'array', { message: 'uniqueItems is allowed only on arrays' })
    .refine(node => !node.calculation || ((node.type === 'number' || node.type === 'integer') && node.evidencePolicy === 'derived'),
    { message: 'calculation requires an integer or number field with evidencePolicy derived' }),
)

export function hasCalculation(node: SchemaNode): boolean {
  return Boolean(node.calculation || node.children?.some(hasCalculation))
}

export const schemaNodesSchema = z.array(schemaNodeSchema).superRefine((nodes, context) => {
  if (nodes.some(node => node.valueSource && hasCalculation(node)))
    context.addIssue({ code: 'custom', message: 'calculation is allowed only on record fields' })
  if (nodes.some((node) => node.children?.some(hasNestedValueSource)))
    context.addIssue({ code: 'custom', message: 'valueSource is allowed only on top-level schema fields' })
  if (nodes.some((node) => node.children?.some(hasNestedRecordIdentity)))
    context.addIssue({ code: 'custom', message: 'recordIdentity is allowed only on top-level schema fields' })
  if (nodes.some((node) => node.recordIdentity && node.valueSource !== undefined))
    context.addIssue({ code: 'custom', message: 'recordIdentity cannot be combined with valueSource' })
  if (nodes.some((node) => node.recordIdentity && !isRecordIdentityFieldType(node.type)))
    context.addIssue({
      code: 'custom',
      message: 'recordIdentity is allowed only on verbatim-string, string, integer, number, or date fields',
    })
  if (nodes.filter((node) => node.recordIdentity).length > 1)
    context.addIssue({ code: 'custom', message: 'at most one schema field may be marked as recordIdentity' })
})
/** UTF-8 bytes of one saved definition, including its record scope. */
export const MAX_SCHEMA_DEFINITION_BYTES = 4 * 1024 * 1024
export const recordDescriptionSchema = z.string().trim().min(1).max(1_000)
export const schemaDefinitionSchema = z
  .object({
    recordDescription: recordDescriptionSchema,
    schemaNodes: schemaNodesSchema,
  })
  .strict()

export type SchemaDefinition = z.infer<typeof schemaDefinitionSchema>

/**
 * The task scope of a saved extraction definition: `document` (Article) is one document-level object, `records`
 * (Catalog) a collection of record objects; either may contain arrays. It is stored beside the tree
 * (`SchemaRevision.recordScope`), never inside it, and is never inferred from array fields or model output.
 */
export const RECORD_SCOPES = ['document', 'records'] as const
export const recordScopeSchema = z.enum(RECORD_SCOPES)
export type RecordScope = z.infer<typeof recordScopeSchema>

const scopeOfStrategy = { ARTICLE: 'document', CATALOG: 'records' } as const satisfies Record<ExtractionStrategy, RecordScope>

/** The record scope an Extraction Strategy runs: Article ↔ document, Catalog ↔ records. */
export function recordScopeOf(strategy: ExtractionStrategy): RecordScope {
  return scopeOfStrategy[strategy]
}

/** The Extraction Strategy (the user-facing Article/Catalog selection) of a record scope. */
export function strategyOf(scope: RecordScope): ExtractionStrategy {
  return scope === 'document' ? 'ARTICLE' : 'CATALOG'
}

/**
 * A saved definition as every revision boundary reads it: the stored tree and the revision's record scope. A null
 * scope is an undeclared legacy definition (its task selection was ambiguous): a choice is required before it runs.
 */
export const savedSchemaDefinitionSchema = schemaDefinitionSchema
  .extend({ recordScope: recordScopeSchema.nullable() })
  .strict()

export type SavedSchemaDefinition = z.infer<typeof savedSchemaDefinitionSchema>

export function parseSavedSchemaDefinition(value: unknown): SavedSchemaDefinition {
  return savedSchemaDefinitionSchema.parse(value)
}

/** A stored tree read together with its revision's record scope. */
export function savedSchemaDefinition(schemaTree: unknown, recordScope: unknown): SavedSchemaDefinition {
  return parseSavedSchemaDefinition({ ...parseSchemaDefinition(schemaTree), recordScope })
}

export function parseSchemaDefinition(value: unknown): SchemaDefinition {
  return schemaDefinitionSchema.parse(value)
}

function validateBatchSuggestionNodes(nodes: readonly SchemaNode[]): void {
  const names = new Set<string>()
  for (const node of nodes) {
    if (names.has(node.name))
      throw new Error(
        `Schema suggestions cannot repeat field name ${node.name}.`,
      )
    names.add(node.name)
    if (node.children) validateBatchSuggestionNodes(node.children)
  }
}

/**
 * The single executable-draft boundary for Batch Schema Suggestions. It is
 * shared by model output, editable-draft HTTP validation, UI run gating, and
 * the atomic suggestion-to-batch transaction.
 */
export function parseBatchSuggestionDefinition(value: unknown): SchemaDefinition {
  const definition = parseSchemaDefinition(value)
  validateBatchSuggestionNodes(definition.schemaNodes)
  return definition
}

export function parseSchemaNodes(value: unknown): SchemaNode[] {
  return schemaNodesSchema.parse(value)
}

function hasNestedValueSource(node: SchemaNode): boolean {
  return node.valueSource !== undefined || Boolean(node.children?.some(hasNestedValueSource))
}

function hasNestedRecordIdentity(node: SchemaNode): boolean {
  return node.recordIdentity !== undefined || Boolean(node.children?.some(hasNestedRecordIdentity))
}

export type EnumeratedField = {
  id: string
  key: string
  path: readonly string[]
  node: SchemaNode
}

function fieldPathKey(path: readonly string[]): string {
  return path
    .map((segment) => segment.replaceAll('\\', '\\\\').replaceAll('.', '\\.'))
    .join('.')
}

export const mkId = () => crypto.randomUUID()

export function templateToNodes(value: unknown): SchemaNode[] {
  if (!isRecord(value)) return []
  return Object.entries(value)
    .filter(([name]) => name !== '_description')
    .map(([name, child]) => {
      if (child === 'array')
        return { id: mkId(), name, type: 'array', itemType: 'string' }
      if (Array.isArray(child)) {
        const first = child[0]
        if (isRecord(first)) {
          const description = typeof first._description === 'string' ? first._description : undefined
          return { id: mkId(), name, type: 'array', children: templateToNodes(first), ...(description && { description }) }
        }
        if (isAllowedValues(child)) {
          return { id: mkId(), name, type: 'string', allowedValues: child }
        }
        return { id: mkId(), name, type: 'array', itemType: isScalarFieldType(first) ? first : 'string' }
      }
      if (isRecord(child)) {
        const description = typeof child._description === 'string' ? child._description : undefined
        return { id: mkId(), name, type: 'object', children: templateToNodes(child), ...(description && { description }) }
      }
      return { id: mkId(), name, type: isScalarFieldType(child) ? child : 'string' }
    })
}

/** A scalar field's note by its exact field-name path from the root (no array indexes): a compact template's type
 *  tokens cannot hold one, so a Schema Suggestion returns its notes beside the template. */
export type FieldNote = { path: string[]; description: string }

/** A Schema Suggestion supplies its sidecar, even when empty, to mark both scalar and group notes as suggested. */
export function templateToSchemaDefinition(value: unknown, suggestedNotes?: readonly FieldNote[]): SchemaDefinition {
  if (!isRecord(value) || typeof value._description !== 'string')
    throw new Error('The Extraction Schema requires a root record description.')
  const nodes = templateToNodes(value)
  return parseSchemaDefinition({
    recordDescription: value._description,
    schemaNodes: suggestedNotes ? withSuggestedNotes(nodes, suggestedNotes) : nodes,
  })
}

function withSuggestedNotes(nodes: SchemaNode[], notes: readonly FieldNote[]): SchemaNode[] {
  const byPath = new Map(notes.map(({ path, description }) => [fieldPathKey(path), description.trim()]))
  const apply = (level: SchemaNode[], parent: readonly string[]): SchemaNode[] => level.map((node) => {
    const path = [...parent, node.name]
    const described = node.children ? { ...node, children: apply(node.children, path) } : node
    const description = node.children ? node.description : byPath.get(fieldPathKey(path))
    return description ? { ...described, description, descriptionSource: 'suggested' } : described
  })
  return apply(nodes, [])
}

/** The template of a definition's tree; a saved definition's record scope is not part of the template. */
export function schemaDefinitionToTemplate(
  definition: SchemaDefinition | SavedSchemaDefinition,
): Record<string, unknown> {
  const parsed = parseSchemaDefinition({ recordDescription: definition.recordDescription, schemaNodes: definition.schemaNodes })
  return {
    _description: parsed.recordDescription,
    ...nodesToTemplate(parsed.schemaNodes),
  }
}

export function nodesToTemplate(nodes: readonly SchemaNode[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const node of nodes) {
    if (Object.hasOwn(out, node.name)) throw new Error(`Duplicate field name: ${node.name}`)
    if (node.children !== undefined) {
      const children = nodesToTemplate(node.children)
      const group = node.description ? { _description: node.description, ...children } : children
      out[node.name] = node.type === 'array' ? [group] : group
    } else if (node.allowedValues) {
      out[node.name] = node.allowedValues
    } else {
      out[node.name] = node.type === 'array' ? [node.itemType] : node.type
    }
  }
  return out
}

function scalarNodeZod(type: ScalarFieldType): z.ZodType {
  switch (type) {
    case 'number':
      return z.number()
    case 'integer':
      return z.number().int()
    case 'boolean':
      return z.boolean()
    case 'verbatim-string':
    case 'date':
    case 'string':
      return z.string()
  }
}

function schemaNodeToZod(node: SchemaNode): z.ZodType {
  if (node.children !== undefined) {
    const shape = Object.fromEntries(
      node.children.map((child) => [child.name, schemaNodeToZod(child).nullable().optional()]),
    )
    const object = z.object(shape).strict()
    return node.type === 'array' ? z.array(object) : object
  }
  if (node.allowedValues) return z.enum(node.allowedValues as [string, ...string[]])
  if (node.type === 'array') return z.array(scalarNodeZod(node.itemType))
  return scalarNodeZod(node.type)
}

/**
 * A schema-constrained-generation counterpart to `nodesToTemplate`: every
 * object level is `.strict()` so extra model-generated keys are excluded by
 * the generation contract. Fields stay nullable/optional — a value the
 * model can't find in the source must remain omissible, not fabricated.
 */
export function schemaNodesToZod(nodes: readonly SchemaNode[]): z.ZodType {
  const shape = Object.fromEntries(
    nodes.map((node) => [node.name, schemaNodeToZod(node).nullable().optional()]),
  )
  return z.object(shape).strict()
}

export function enumerateFieldPaths(nodes: readonly SchemaNode[]): EnumeratedField[] {
  const fields: EnumeratedField[] = []
  const visit = (level: readonly SchemaNode[], parentPath: readonly string[]) => {
    for (const node of level) {
      const path = [...parentPath, node.name]
      // Joining every ancestor name for every descendant can expand a valid
      // spreadsheet into gigabytes of keys. Most callers use only the id or path.
      fields.push({ id: node.id, get key() { return fieldPathKey(path) }, path, node })
      if (node.children) visit(node.children, path)
    }
  }
  visit(nodes, [])
  return fields
}

/** Keep each name once per sibling group, even when many fields share a long prefix.
 *  An ambiguous path has no unique field. Its descendants are indexed independently. */
export function indexFieldPaths(fields: readonly EnumeratedField[]) {
  type Branch = { children?: Map<string, Branch>; field?: EnumeratedField | null }
  const root: Branch = {}
  const duplicates: EnumeratedField[] = []
  for (const field of fields) {
    let branch = root
    for (const name of field.path) {
      const children: Map<string, Branch> = branch.children ??= new Map()
      let next = children.get(name)
      if (!next) {
        next = {}
        children.set(name, next)
      }
      branch = next
    }
    if (branch.field === undefined) branch.field = field
    else if (branch.field !== null) {
      duplicates.push(field)
      branch.field = null
    }
  }
  function unique(path: readonly string[]) {
    let branch = root
    for (const name of path) {
      const next: Branch | undefined = branch.children?.get(name)
      if (!next) return undefined
      branch = next
    }
    return branch.field ?? undefined
  }
  return { unique, duplicates }
}

export function duplicateFieldKeys(fields: readonly EnumeratedField[]): string[] {
  return indexFieldPaths(fields).duplicates.map(field => field.key)
}

const RESERVED_TEMPLATE_KEYS = new Set(['__proto__', 'constructor', 'prototype', '_description'])

/** A saved draft can contain incomplete groups. All hosts must validate the
 * same field tree before admission, without limiting what can be edited. */
export function executableSchemaIssue(nodes: readonly SchemaNode[], scope: RecordScope) {
  const fields = enumerateFieldPaths(nodes)
  if (!fields.some(({ node }) => node.children === undefined))
    return { kind: 'empty', message: 'Add at least one field to the template.' }
  if (fields.some(({ node }) => node.children?.length === 0))
    return { kind: 'group', message: 'Add at least one field to each group.' }
  if (new Set(fields.map(field => field.id)).size !== fields.length || fields.some(({ node }) => !node.id.trim()))
    return { kind: 'id', message: 'Give each field a unique, non-empty identifier.' }
  // Unified Catalog writes the occurrence text inside each list item.
  if (scope === 'records' && fields.some(({ node }) =>
    node.type === 'array' && node.children?.some(child => child.name === '_item_text')))
    return { kind: 'reserved', message: 'Rename reserved field "_item_text" inside Catalog list items.' }
  const reserved = fields.find(({ node }) => RESERVED_TEMPLATE_KEYS.has(node.name))
  if (reserved)
    return { kind: 'reserved', message: `Rename reserved field "${reserved.node.name}".` }
  if (duplicateFieldKeys(fields).length)
    return { kind: 'duplicate', message: 'Give each field a different name within its group.' }
  return null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const parseExtractionSchema = parseSchemaDefinition

/** Resolve a Value Disagreement's child IDs, only through object fields. */
export function schemaPathNames(node: SchemaNode, ids: readonly string[]): string[] | undefined {
  const names: string[] = []
  for (const id of ids) {
    if (node.type !== 'object') return undefined
    const child = node.children?.find(each => each.id === id)
    if (!child) return undefined
    names.push(child.name)
    node = child
  }
  return names
}
