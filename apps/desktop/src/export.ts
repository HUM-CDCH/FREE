import { parseSavedSchemaDefinition } from 'extraction/schema'
import {
  buildDurableExportPayload,
  DEFAULT_EXPORT_CHOICES,
  type DurableExportFixed,
  type DurableExportValue,
  type ExportChoices,
  type ExportFormat,
  type ExportPayload,
} from 'extraction-result-export'
import { displayName } from './library.ts'
import { durableStatusOf, type Job } from './queue.ts'
import type { Reviews } from './reviews.ts'

export { DEFAULT_EXPORT_CHOICES, type DurableExportFixed, type ExportChoices, type ExportFormat, type ExportPayload }

/** Pure Web-parity export payload builder shared with Studio (`extraction-result-export`). */
export async function renderDurable(
  fixed: DurableExportFixed,
  values: readonly DurableExportValue[],
  format: ExportFormat,
  choices: ExportChoices = DEFAULT_EXPORT_CHOICES,
  sourceName?: string,
): Promise<ExportPayload> {
  return buildDurableExportPayload(
    fixed,
    values,
    format,
    choices,
    sourceName ? displayName(sourceName) : fixed.state.extractionId,
  )
}

/** Project only the selected snapshot and decision revision. Connection and reader internals stay private. */
export async function render(
  job: Job,
  page: ReturnType<Reviews['read']>,
  format: 'csv' | 'xlsx' | 'json',
  choices: ExportChoices = DEFAULT_EXPORT_CHOICES,
): Promise<Uint8Array> {
  const { inputs } = job
  const schema = parseSavedSchemaDefinition(inputs.schema)
  const sourceDocument = displayName(String(inputs.sourceName ?? job.id))
  const saved = page.values.filter(v => v.processing === 'saved')
  const count = (action: string) => saved.filter(v => v.correction?.decision.action === action).length
  const fixed: DurableExportFixed = {
    state: {
      extractionId: job.id,
      strategy: inputs.strategy,
      sourceRevisionId: inputs.sourceRevisionId,
      selection: {
        ordinal: null,
        schemaTree: { schemaNodes: schema.schemaNodes },
      },
    },
    page: {
      status: durableStatusOf(job),
      snapshotVersion: page.version,
      feedbackVersion: page.revision,
      finalization: page.finalized ? { snapshotVersion: page.version, feedbackVersion: page.revision } : null,
      review: null,
      reviewCounts: {
        approved: count('APPROVED'),
        edited: count('EDITED'),
        rejected: count('REJECTED'),
        toCheck: page.remaining,
      },
    },
  }
  const payload = await renderDurable(fixed, page.values, format, choices, sourceDocument)
  return payload.bytes
}
