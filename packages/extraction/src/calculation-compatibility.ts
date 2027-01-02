import { ExtractionError } from './errors.js'
import { supportsDeclaredCalculations, type ExtractionMethodIntent } from './extraction-method.js'
import { executableSchemaIssue, hasCalculation, schemaDefinitionSchema } from './schema.js'
import type { ExtractionStrategy } from './types.js'

/** Saving a draft need not make it executable. Validate only the selection being admitted. */
export function refuseUnusableTemplate(method: ExtractionMethodIntent, schemaTree: unknown, strategy?: ExtractionStrategy): void {
  const schema = schemaDefinitionSchema.safeParse(schemaTree)
  if (!schema.success) throw new ExtractionError('invalid_schema_revision', 'The selected Schema Revision is invalid.')
  const issue = executableSchemaIssue(schema.data.schemaNodes, strategy === 'CATALOG' || 'unified' in method.settings ? 'records' : 'document')
  if (issue) throw new ExtractionError('invalid_schema_revision', issue.message)
  if (schema.data.schemaNodes.some(hasCalculation)
    && !('reader' in method.settings && strategy === 'ARTICLE')
    && !('article' in method.settings && supportsDeclaredCalculations(method.settings.article))) throw new ExtractionError('invalid_extraction_method',
    'Calculated fields need one record per document. In Advanced, choose Full source, Plain text and Source labels, or use a template without calculations.')
}
