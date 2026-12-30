import { enumerateFieldPaths, mkId, templateToSchemaDefinition, type FieldNote, type SchemaDefinition, type SchemaNode } from 'extraction/schema'
import { preserveNodeIdsFromBase } from './schemaChanges.js'

/** Normalize externally supplied node trees defensively (stable unique ids). */
function withUniqueNodeIds(nodes: readonly SchemaNode[]): SchemaNode[] {
  const seen = new Set<string>()
  const visit = (node: SchemaNode): SchemaNode => {
    let id = node.id
    while (seen.has(id)) id = mkId()
    seen.add(id)
    return node.children === undefined
      ? { ...node, id }
      : { ...node, id, children: node.children.map(visit) }
  }
  return nodes.map(visit)
}

export function normalizeSchemaDefinition(
  definition: SchemaDefinition,
): SchemaDefinition {
  return {
    recordDescription: definition.recordDescription,
    schemaNodes: withUniqueNodeIds(definition.schemaNodes),
  }
}

export type NoteRewrite = Readonly<{
  id: string
  path: readonly string[]
  original: string
  proposed: string
}>

/** Matching researcher notes survive generation verbatim. Keep proposed text outside
 * the saved definition until the researcher explicitly chooses it. */
export function reconcileGeneratedSchema(
  generated: SchemaDefinition,
  base: SchemaDefinition | null,
  rewrites: NoteRewrite[],
): SchemaDefinition {
  if (!base) return normalizeSchemaDefinition(generated)
  const definition = normalizeSchemaDefinition({
    ...generated, schemaNodes: preserveNodeIdsFromBase(generated.schemaNodes, base.schemaNodes),
  })
  const researcherNotes = new Map<string, string>()
  for (const { path, node } of enumerateFieldPaths(base.schemaNodes)) {
    if (node.description && !node.descriptionSource) researcherNotes.set(JSON.stringify(path), node.description)
  }
  for (const { path, node } of enumerateFieldPaths(definition.schemaNodes)) {
    const original = researcherNotes.get(JSON.stringify(path))
    if (!original) continue
    const proposed = node.description?.trim()
    if (proposed && proposed !== original.trim()) rewrites.push({ id: node.id, path, original, proposed })
    node.description = original
    delete node.descriptionSource
  }
  return definition
}

export function generatedDefinition(template: unknown, notes: readonly FieldNote[], base: SchemaDefinition | null) {
  const rewrites: NoteRewrite[] = []
  const definition = reconcileGeneratedSchema(templateToSchemaDefinition(template, notes), base, rewrites)
  return { definition, rewrites }
}
