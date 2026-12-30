import { createHash } from 'node:crypto'
import { parseBatchSuggestionDefinition } from 'extraction/schema'
import { batchSchemaSuggestionSchema, type BatchSchemaSuggestion } from '../../studio/shared/batchSchemaSuggestion.contract.ts'
import { fingerprint } from './queue.ts'

export const spreadsheetKey = (id: string) => createHash('sha256').update('spreadsheet:' + id).digest('hex')

// The writer retains source revision pins and the last settled suggestion.
// A provider configuration, Markdown and intermediate prompts never belong here.
export const SUGGESTION_DDL = `
CREATE TABLE IF NOT EXISTS batch_schema_suggestion(
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  selectionKey TEXT NOT NULL CHECK(length(selectionKey)=64),
  attempt INTEGER NOT NULL CHECK(attempt>0),
  status TEXT NOT NULL CHECK(status IN ('RUNNING','FAILED','COMPLETED')),
  phase TEXT CHECK(phase IN ('SOURCES','MERGING','READY','HETEROGENEOUS')),
  sources TEXT NOT NULL CHECK(json_valid(sources) AND json_type(sources)='array'),
  proposal TEXT CHECK(proposal IS NULL OR json_valid(proposal)),
  coverage TEXT CHECK(coverage IS NULL OR json_valid(coverage)),
  failure TEXT,
  spreadsheetId TEXT REFERENCES project_spreadsheet_version(id) ON DELETE CASCADE,
  columnFieldMapping TEXT CHECK(columnFieldMapping IS NULL OR json_valid(columnFieldMapping)),
  savedRevisionId TEXT REFERENCES schema_revision(id) ON DELETE SET NULL,
  createdAt TEXT NOT NULL,
  UNIQUE(projectId,selectionKey),
  CHECK((spreadsheetId IS NULL AND columnFieldMapping IS NULL AND json_array_length(sources) BETWEEN 1 AND 50)
    OR (spreadsheetId IS NOT NULL AND columnFieldMapping IS NOT NULL AND json_array_length(sources)=0))
) STRICT;
`

const failureMessages = {
  cancelled: 'Suggestion stopped.',
  interrupted: 'The application closed before the suggestion was complete.',
  connection_changed: 'The model connection changed. Review it and try again.',
  credential_missing: 'Model key not available.',
  secret_in_message: 'The suggestion contains sensitive connection information.',
  invalid_source: 'A source could not be read.',
  invalid_model_output: 'The model did not return valid fields.',
  model_output_truncated: 'The model response was cut short.',
  context_exceeded: 'The model context is too small for this suggestion.',
  merge_input_too_large: 'The suggested fields are too large to combine.',
  schema_too_large: 'The suggested template exceeds the size limit.',
  provider_unavailable: 'The model is unavailable. Try again.',
  operation_failed: 'The template suggestion could not be completed.',
}

export function suggestionFailureCode(reason: unknown): keyof typeof failureMessages {
  const code = reason instanceof Error ? reason.message : reason
  return typeof code === 'string' && Object.hasOwn(failureMessages, code)
    ? code as keyof typeof failureMessages
    : 'operation_failed'
}

export function parseStoredSuggestion(row: Record<string, unknown>): BatchSchemaSuggestion {
  const code = suggestionFailureCode(row.failure)
  if (row.failure !== null && row.failure !== code) throw Error('invalid_suggestion')
  const suggestion = batchSchemaSuggestionSchema.parse({
    batchSchemaSuggestionId: row.id,
    projectContextId: row.projectId,
    selectionKey: row.selectionKey,
    attempt: row.attempt,
    executionStatus: row.status,
    phase: row.phase,
    sourceKind: row.spreadsheetId ? 'SPREADSHEET' : 'DOCUMENTS',
    projectSpreadsheetVersionId: row.spreadsheetId,
    columnFieldMapping: JSON.parse(String(row.columnFieldMapping)),
    sources: JSON.parse(String(row.sources)),
    proposal: row.proposal === null ? null : parseBatchSuggestionDefinition(JSON.parse(String(row.proposal))),
    sourceCoverage: JSON.parse(String(row.coverage)),
    // The link belongs to the previous proposal. Keep it on disk for failed or
    // stopped retries, but never let the panel adopt it during regeneration.
    savedSchema: row.status === 'RUNNING' || row.savedRevisionId === null ? null
      : { extractionSchemaId: row.savedSchemaId, schemaRevisionId: row.savedRevisionId },
    failure: row.failure === null ? null : { code, message: failureMessages[code] },
    createdAt: row.createdAt,
  })
  const { phase, executionStatus, sourceCoverage, sources, proposal, savedSchema } = suggestion
  if (
    suggestion.selectionKey !== (suggestion.sourceKind === 'SPREADSHEET'
      ? spreadsheetKey(suggestion.batchSchemaSuggestionId) : fingerprint(sources)) ||
    (executionStatus === 'FAILED') !== Boolean(suggestion.failure) ||
    (phase === 'READY') !== Boolean(proposal?.schemaNodes.length) ||
    (phase !== 'READY' && (proposal || savedSchema)) ||
    (executionStatus === 'COMPLETED' && phase !== 'READY' && phase !== 'HETEROGENEOUS') ||
    (executionStatus !== 'RUNNING' && (phase === 'SOURCES' || phase === 'MERGING')) ||
    (suggestion.sourceKind === 'SPREADSHEET' && (executionStatus !== 'COMPLETED' || phase !== 'READY' || sourceCoverage)) ||
    new Set(sources.map(s => s.sourceDocumentId)).size !== sources.length ||
    new Set(sources.map(s => s.sourceRepresentationRevisionId)).size !== sources.length ||
    (sourceCoverage && (sourceCoverage.length !== sources.length ||
      sourceCoverage.some((entry, i) => entry.sourceDocumentId !== sources[i]?.sourceDocumentId)))
  ) throw Error('invalid_suggestion')
  return suggestion
}
