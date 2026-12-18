import type { FieldEdit, SchemaAddition, SchemaEditResponse } from '../shared/schemaEdit.contract.js'
import {
  duplicateFieldKeys,
  enumerateFieldPaths,
  schemaDefinitionToTemplate,
  templateToSchemaDefinition,
  type SchemaDefinition,
  type SchemaNode,
} from 'extraction/schema'
import type { ScalarFieldType } from 'extraction/allowed-values'
import { withFieldDescriptions } from './_schema_edit_output.js'
import { chatHistoryText } from './_schema.js'
import type { ChatHistory } from '../shared/schemaChat.contract.js'

export const NO_EDIT_SOURCE = 'No source document accompanies this schema edit; revise the schema from the change request alone.'
export const SCHEMA_EDIT_FAILED: SchemaEditResponse = { status: 'failed', message: 'Schema edit generation failed.' }

export function duplicateFieldRefusal(definition: SchemaDefinition): SchemaEditResponse | null {
  const duplicates = duplicateFieldKeys(enumerateFieldPaths(definition.schemaNodes))
  if (duplicates.length) {
    return { status: 'refused', message: `Duplicate field paths: ${duplicates.join(', ')}` }
  }
  return null
}

export function withoutNotes(nodes: readonly SchemaNode[]): SchemaNode[] {
  return nodes.map((node) => {
    const bare: SchemaNode = node.children ? { ...node, children: withoutNotes(node.children) } : { ...node }
    delete bare.description
    delete bare.descriptionSource
    return bare
  })
}

/** The current schema as an edit chat's question reads it. */
export function schemaChatContext(definition: SchemaDefinition): string {
  return `The researcher's current extraction schema:\n${JSON.stringify(schemaDefinitionToTemplate(definition), null, 2)}`
}

/** The Schema Suggestion instruction for an edit: the current template, its field notes and the change request. */
export function schemaRevisionInstruction(definition: SchemaDefinition, request: string, history: ChatHistory = []): string {
  const notes = enumerateFieldPaths(definition.schemaNodes)
    .filter(({ node }) => node.description)
    .map(({ path, node }) => `- ${path.join('.')}: ${node.description}`)
  const conversation = chatHistoryText(history)
  return `Revise the researcher's current extraction schema according to the change request, and return the complete revised schema in the same template form.

Current schema:
${JSON.stringify(schemaDefinitionToTemplate({ ...definition, schemaNodes: withoutNotes(definition.schemaNodes) }), null, 2)}
${notes.length ? `\nField notes from the current schema:\n${notes.join('\n')}\n` : ''}${conversation ? `\n${conversation}\n` : ''}
Change request:
${request.trim()}

Keep every field, its name, its type and its nesting exactly as they are unless the change request asks to change them, and keep "_description" unless the change request is about what one record is. Return the whole schema, including the unchanged fields, never only the changed ones.`
}

/**
 * The proposal that turns `current` into `revised`. Fields are matched by name level by level. A field left unmatched
 * is renamed when it is its level's only unmatched pair, or when the revision has an unmatched field of the same shape
 * in its place; any other is removed, and an unmatched revised field is added (an added group's own fields follow it
 * as further additions). Unchanged fields are left out.
 */
export function schemaEditBetween(
  current: readonly SchemaNode[],
  revised: readonly SchemaNode[],
): { fields: Record<string, FieldEdit>; additions: SchemaAddition[] } {
  const fields: Record<string, FieldEdit> = {}
  const additions: SchemaAddition[] = []
  const add = (node: SchemaNode, parentPath: readonly string[]) => {
    const path = [...parentPath, node.name]
    additions.push({ path, ...nodeShape(node), ...(node.description && { description: node.description }) })
    node.children?.forEach((child) => add(child, path))
  }
  const compare = (level: readonly SchemaNode[], next: readonly SchemaNode[], parentPath: readonly string[]) => {
    const unmatched = next.filter((node) => !level.some((old) => old.name === node.name))
    const orphans = level.filter((old) => !next.some((node) => node.name === old.name))
    const renames = new Map<SchemaNode, SchemaNode>()
    if (orphans.length === 1 && unmatched.length === 1) renames.set(orphans[0]!, unmatched[0]!)
    else for (const old of orphans) {
      const node = next[level.indexOf(old)]
      if (node && unmatched.includes(node) && sameShape(old, node)) renames.set(old, node)
    }
    const renamedTo = new Set(renames.values())
    for (const old of level) {
      const node = next.find((candidate) => candidate.name === old.name) ?? renames.get(old)
      if (!node) {
        fields[old.id] = { name: old.name, removed: true, ...nodeShape(old) }
        continue
      }
      // Absent notes stay unchanged; an edit's note sidecar can also supply text or an explicit empty clear.
      const edit: FieldEdit = { name: node.name, removed: false, description: node.description ?? null, ...nodeShape(node, old) }
      if (changesField(old, edit)) fields[old.id] = edit
      if (node.children) compare(old.children ?? [], node.children, [...parentPath, node.name])
    }
    for (const node of unmatched) if (!renamedTo.has(node)) add(node, parentPath)
  }
  compare(current, revised, [])
  return { fields, additions }
}

function sliceUtf16Safe(text: string, limit: number): string {
  const safe = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text
  if (safe.length <= limit) return safe
  let end = limit
  if (end > 0) {
    const code = safe.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return safe.slice(0, end)
}

/** Build a diffable `SchemaEditResponse` from a current definition and the model's revised template + note sidecar. */
export function buildSchemaEditProposal(
  definition: SchemaDefinition,
  template: Record<string, unknown>,
  fieldDescriptions?: unknown,
): SchemaEditResponse {
  let revised: SchemaDefinition
  let inline: Map<string, string | undefined>
  try {
    revised = templateToSchemaDefinition(template)
    inline = new Map(enumerateFieldPaths(revised.schemaNodes).map(({ path, node }) => [JSON.stringify(path), node.description]))
    // Only the sidecar changes a note: a group note copied into the template is not a change request.
    revised.schemaNodes = withFieldDescriptions(withoutNotes(revised.schemaNodes), fieldDescriptions)
  } catch {
    return SCHEMA_EDIT_FAILED
  }
  const { fields, additions } = schemaEditBetween(definition.schemaNodes, revised.schemaNodes)
  // A group the edit adds has no note to copy: the one written for it inside the template is its note.
  const noted = additions.map((addition) => {
    const note = addition.description == null ? inline.get(JSON.stringify(addition.path)) : undefined
    return note ? { ...addition, description: note } : addition
  })
  const nextDescription = sliceUtf16Safe(revised.recordDescription.trim(), 1_000)
  const recordDescription =
    nextDescription.length > 0 && nextDescription !== definition.recordDescription.trim()
      ? nextDescription
      : undefined
  return {
    status: 'proposed',
    fields,
    additions: noted,
    issues: [],
    ...(recordDescription !== undefined ? { recordDescription } : {}),
  }
}

type NodeShape =
  | { type: 'array'; itemType: ScalarFieldType | null }
  | { type: 'string'; allowedValues?: string[] }
  | { type: Exclude<SchemaNode['type'], 'array' | 'string'> }

/** A node's type as an edit or an addition gives it; a closed set the revision dropped from `old` is cleared ([]). */
function nodeShape(node: SchemaNode, old?: SchemaNode): NodeShape {
  if (node.type === 'array') return { type: 'array', itemType: node.children ? null : node.itemType }
  if (node.type === 'string') {
    const allowedValues = node.allowedValues ?? (old?.allowedValues ? [] : undefined)
    return { type: 'string', ...(allowedValues && { allowedValues }) }
  }
  return { type: node.type }
}

function sameShape(left: SchemaNode, right: SchemaNode): boolean {
  return left.type === right.type && (left.children === undefined) === (right.children === undefined) && left.itemType === right.itemType
}

function changesField(old: SchemaNode, edit: FieldEdit): boolean {
  if (edit.name !== old.name || edit.type !== old.type) return true
  if (edit.description != null && edit.description !== (old.description ?? '')) return true
  if (edit.type === 'array') return edit.itemType !== (old.children ? null : old.itemType)
  if (edit.type === 'string' && edit.allowedValues != null)
    return JSON.stringify(edit.allowedValues.length ? edit.allowedValues : undefined) !== JSON.stringify(old.allowedValues)
  return false
}
