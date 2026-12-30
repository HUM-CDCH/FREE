import { enumerateFieldPaths, schemaDefinitionToTemplate, type SavedSchemaDefinition } from 'extraction/schema'

import type { NoteRewrite } from '../../studio/shared/generatedSchema.ts'

/** Only the pending model response contains these rewrites. Studio's shared
 * editor compares this candidate against the base on live and recovery paths. */
export function generationCandidate(definition: SavedSchemaDefinition, rewrites?: readonly NoteRewrite[]) {
  if (!rewrites?.length) return definition
  const candidate = structuredClone(definition)
  const proposed = new Map(rewrites.map(rewrite => [rewrite.id, rewrite]))
  for (const { id, node } of enumerateFieldPaths(candidate.schemaNodes)) {
    const rewrite = proposed.get(id)
    if (rewrite && node.description === rewrite.original) {
      node.description = rewrite.proposed
      node.descriptionSource = 'suggested'
    }
  }
  return candidate
}

/** One projection for the live response and a generation reopened by Studio's recovery hook. */
export function generatedTemplate(definition: SavedSchemaDefinition) {
  return {
    template: schemaDefinitionToTemplate(definition),
    fieldDescriptions: enumerateFieldPaths(definition.schemaNodes)
      .filter(({ node }) => !node.children && typeof node.description === 'string' && node.description.trim().length > 0)
      .map(({ path, node }) => ({ path: [...path], description: node.description!.trim() })),
  }
}
