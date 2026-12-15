import { ExtractionError } from './errors.js'
import { sourceBatchReading, type ExtractionMethodIntent } from './extraction-method.js'
import { hasCalculation, schemaDefinitionSchema } from './schema.js'

/** A declared arithmetic operation needs the Article reader that verifies its two source operands. */
export function refuseUnsupportedCalculations(method: ExtractionMethodIntent, schemaTree: unknown): void {
  if ('article' in method.settings && method.settings.article.reading && sourceBatchReading(method.settings.article)) return
  const schema = schemaDefinitionSchema.safeParse(schemaTree)
  if (!schema.success) throw new ExtractionError('invalid_extraction_pins', 'The selected Schema Revision is invalid.')
  if (schema.data.schemaNodes.some(hasCalculation)) throw new ExtractionError('invalid_extraction_method',
    'Declared calculations require full-source Article with plain rendering and semantic verification.')
}
