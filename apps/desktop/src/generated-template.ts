import { enumerateFieldPaths, schemaDefinitionToTemplate, type SavedSchemaDefinition } from 'extraction/schema'

/** One projection for the live response and a generation reopened by Studio's recovery hook. */
export function generatedTemplate(definition: SavedSchemaDefinition) {
  return {
    template: schemaDefinitionToTemplate(definition),
    fieldDescriptions: enumerateFieldPaths(definition.schemaNodes)
      .filter(({ node }) => !node.children && typeof node.description === 'string' && node.description.trim().length > 0)
      .map(({ path, node }) => ({ path: [...path], description: node.description!.trim() })),
  }
}
