import { authenticatedFetch } from '../auth/authenticatedFetch.ts'
import { ensureModelKeysSent } from '../modelKeys/modelKeyHandoff'
import {
  batchCompareProjectionsResponseSchema,
  type BatchCompareProjectionsResponse,
} from '../../shared/batchCompare.contract'
import {
  batchExtractionEstimateRequestSchema,
  batchExtractionEstimateResponseSchema,
  batchExtractionOpenResponseSchema,
  batchExtractionListResponseSchema,
  batchExtractionResponseSchema,
  projectExtractionsResponseSchema,
  type BatchExtractionEstimateRequest,
  type BatchExtractionEstimateResponse,
} from '../../shared/batchExtraction.contract'
import {
  batchSchemaSuggestionErrorResponseSchema,
  batchSchemaSuggestionCreateFromSpreadsheetRequestSchema,
  batchSchemaSuggestionCreateRequestSchema,
  batchSchemaSuggestionListResponseSchema,
  batchSchemaSuggestionResponseSchema,
  batchSchemaSuggestionRetryRequestSchema,
  type BatchSchemaSuggestion,
  type BatchSchemaSuggestionFailure,
} from '../../shared/batchSchemaSuggestion.contract'
import type { ExtractionMethodIntent } from 'extraction/extraction-method'
import {
  projectSpreadsheetErrorResponseSchema,
  projectSpreadsheetVersionResponseSchema,
  type ProjectSpreadsheetVersion,
} from '../../shared/projectSpreadsheet.contract'
import type { ExtractionStrategy } from '../../shared/extraction.contract'
import { isRecord } from '../../shared/template'
import { notifySchemaMutation, trackSchemaWrite } from '../schemaRevisions'

export class BatchSchemaSuggestionRequestError extends Error {
  readonly status: number
  readonly failure: BatchSchemaSuggestionFailure

  constructor(status: number, failure: BatchSchemaSuggestionFailure) {
    super(failure.message)
    this.name = 'BatchSchemaSuggestionRequestError'
    this.status = status
    this.failure = failure
  }
}
/** A refused Batch Extraction request, with the server's code when it sent one (e.g. `method_changed`). */
export class BatchRequestError extends Error {
  readonly status: number
  readonly code: string | null
  constructor(status: number, code: string | null, message: string) {
    super(message)
    this.name = 'BatchRequestError'
    this.status = status
    this.code = code
  }
}

let batchHttpForbidden = false

/** Prevents uninjected HTTP batch calls in Desktop builds (fail-closed guard). */
export function setBatchHttpForbidden(forbidden: boolean): void {
  batchHttpForbidden = forbidden
}

async function read(url: string, init?: RequestInit): Promise<unknown> {
  if (batchHttpForbidden) throw new Error('desktop_http_forbidden')
  const response = await authenticatedFetch(url, init)
  const value: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    if (url.startsWith('/api/batch-schema-suggestions')) {
      const parsed = batchSchemaSuggestionErrorResponseSchema.safeParse(value)
      if (parsed.success)
        throw new BatchSchemaSuggestionRequestError(
          response.status,
          parsed.data.error,
        )
    }
    if (url.startsWith('/api/project-spreadsheets')) {
      const parsed = projectSpreadsheetErrorResponseSchema.safeParse(value)
      if (parsed.success) throw new Error(parsed.data.error.message)
    }
    const error = isRecord(value) && isRecord(value.error) ? value.error : null
    const message =
      typeof error?.message === 'string'
        ? error.message
        : `Batch Extraction request failed (HTTP ${response.status}).`
    if (typeof error?.code === 'string' || response.status === 405)
      throw new BatchRequestError(response.status, typeof error?.code === 'string' ? error.code : null, message)
    throw new Error(message)
  }
  return value
}

/** The project's Batch Extractions and each document's latest Extraction. */
export async function listProjectExtractions(projectContextId: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ projectContextId, limit: '50', latest: '1' })
  return projectExtractionsResponseSchema.parse(await read(`/api/batch-extractions?${query}`, { signal }))
}

/** Extra pages need only their members. Direct links never have to scan intervening pages. */
export async function readBatchHistory(
  projectContextId: string,
  request: { beforeBatchExtractionId: string } | { batchExtractionId: string },
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ projectContextId })
  if ('beforeBatchExtractionId' in request) {
    query.set('beforeBatchExtractionId', request.beforeBatchExtractionId)
    query.set('limit', '50')
    return batchExtractionListResponseSchema.parse(await read(`/api/batch-extractions?${query}`, { signal })).batchExtractions
  }
  try {
    const result = await read(`/api/batch-extractions/${encodeURIComponent(request.batchExtractionId)}?${query}`, { signal })
    return [batchExtractionResponseSchema.parse(result).batchExtraction]
  } catch (error) {
    if (error instanceof BatchRequestError && error.status === 404) return []
    throw error
  }
}

/** The read's latest Extractions, as the chat takes them. */
export const projectLatest = ({ latestExtractions, reviewedExtractions, newestExtractionIds }: Awaited<ReturnType<typeof listProjectExtractions>>) =>
  ({ extractions: latestExtractions, reviewed: reviewedExtractions, newest: newestExtractionIds })

/** Both projected diffs across two Batch Extractions, pinned to the same results and feedback. */
export async function compareBatchExtractions(
  params: {
    projectContextId: string
    baselineBatchId: string
    targetBatchId: string
  },
  signal?: AbortSignal,
): Promise<BatchCompareProjectionsResponse> {
  const query = new URLSearchParams({
    projectContextId: params.projectContextId,
    baselineBatchId: params.baselineBatchId,
    targetBatchId: params.targetBatchId,
  })
  return batchCompareProjectionsResponseSchema.parse(
    await read(`/api/batch-extractions/compare?${query}`, { signal }),
  )
}

/** Pre-start wall-clock duration estimate for a candidate Batch Extraction selection. */
export async function estimateBatchExtraction(
  request: BatchExtractionEstimateRequest,
  signal?: AbortSignal,
): Promise<BatchExtractionEstimateResponse> {
  return batchExtractionEstimateResponseSchema.parse(
    await read('/api/batch-extractions/estimate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(batchExtractionEstimateRequestSchema.parse(request)),
      signal,
    }),
  )
}

/**
 * Opens one Batch Extraction over the researcher's selection. The server owns
 * its identity and replays an equal selection unless `force` is explicit, and
 * says which of the two it did through `disposition`. `method` is the saved
 * method the start view showed; the server refuses it if an Apply changed it
 * since.
 */
export async function openBatchExtraction(
  request: {
    projectContextId: string
    schemaRevisionId: string
    strategy: ExtractionStrategy
    sourceDocumentIds: readonly string[]
    force?: boolean
    method: ExtractionMethodIntent
  },
  signal?: AbortSignal,
): Promise<ReturnType<typeof batchExtractionOpenResponseSchema.parse>> {
  return batchExtractionOpenResponseSchema.parse(
    await read('/api/batch-extractions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(request),
      signal,
    }),
  )
}

export async function createBatchSchemaSuggestion(
  projectContextId: string,
  sourceDocumentIds: readonly string[],
  expectedModels: string,
  signal?: AbortSignal,
): Promise<BatchSchemaSuggestion> {
  await ensureModelKeysSent()
  return batchSchemaSuggestionResponseSchema.parse(
    await read('/api/batch-schema-suggestions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(
        batchSchemaSuggestionCreateRequestSchema.parse({
          projectContextId,
          sourceDocumentIds,
          expectedModels,
        }),
      ),
      signal,
    }),
  ).batchSchemaSuggestion
}
/** Derives a schema suggestion from the project's current shared
 *  spreadsheet (upload it first with `uploadProjectSpreadsheet`) — ready
 *  immediately, no document sources involved (spreadsheet-schema-
 *  suggestion spec). `separator` splits a column header into a nested
 *  path when given (e.g. "." groups `measurement.temperature` under a
 *  `measurement` object); omit it to keep every column flat. Every field
 *  is a plain `string`. The suggestion reads only headers. Uploaded rows
 *  are stored separately for evaluation. */
export function createSpreadsheetBatchSchemaSuggestion(
  projectContextId: string,
  separator?: string,
  signal?: AbortSignal,
  projectSpreadsheetVersionId?: string,
): Promise<BatchSchemaSuggestion> {
  return trackSchemaWrite(
    projectContextId,
    (async () => {
      const suggestion = batchSchemaSuggestionResponseSchema.parse(
        await read('/api/batch-schema-suggestions/from-spreadsheet', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(
            batchSchemaSuggestionCreateFromSpreadsheetRequestSchema.parse({
              projectContextId,
              ...(projectSpreadsheetVersionId !== undefined ? { projectSpreadsheetVersionId } : {}),
              separator,
            }),
          ),
          signal,
        }),
      ).batchSchemaSuggestion
      notifySchemaMutation({
        projectContextId,
        kind: 'created',
        extractionSchemaId: suggestion.savedSchema?.extractionSchemaId,
        schemaRevisionId: suggestion.savedSchema?.schemaRevisionId,
      })
      return suggestion
    })(),
  )
}
/** Appends a new version to the project's one shared spreadsheet slot —
 *  never replaces a prior version. Used once per upload; the resulting
 *  version is then reused by `createSpreadsheetBatchSchemaSuggestion` and,
 *  later, gold-standard-corpus population, rather than re-uploaded each
 *  time (project-level sharing, per spreadsheet-schema-suggestion design.md). */
export async function uploadProjectSpreadsheet(
  projectContextId: string,
  file: File,
  signal?: AbortSignal,
): Promise<ProjectSpreadsheetVersion> {
  const form = new FormData()
  form.append('file', file, file.name)
  form.append('projectContextId', projectContextId)
  const parsed = projectSpreadsheetVersionResponseSchema.parse(
    await read('/api/project-spreadsheets', {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: form,
      signal,
    }),
  )
  if (!parsed.projectSpreadsheetVersion)
    throw new Error('The uploaded spreadsheet was not saved.')
  return parsed.projectSpreadsheetVersion
}

/** The project's current spreadsheet version, or null if none has been
 *  uploaded yet. */
export async function getCurrentProjectSpreadsheet(
  projectContextId: string,
  signal?: AbortSignal,
): Promise<ProjectSpreadsheetVersion | null> {
  const query = new URLSearchParams({ projectContextId })
  return projectSpreadsheetVersionResponseSchema.parse(
    await read(`/api/project-spreadsheets?${query}`, { signal }),
  ).projectSpreadsheetVersion
}

export async function listBatchSchemaSuggestions(
  projectContextId: string,
  signal?: AbortSignal,
  documentsOnly = false,
): Promise<BatchSchemaSuggestion[]> {
  const query = new URLSearchParams({ projectContextId })
  if (documentsOnly) query.set('documentsOnly', '1')
  return batchSchemaSuggestionListResponseSchema.parse(
    await read(`/api/batch-schema-suggestions?${query}`, { signal }),
  ).batchSchemaSuggestions
}

/** Saves the suggestion's settled result as an ordinary Extraction Schema, once: a repeat (another tab, an uncertain
 *  answer) returns the schema it saved. */
export function applyBatchSchemaSuggestion(
  projectContextId: string,
  batchSchemaSuggestionId: string,
  signal?: AbortSignal,
): Promise<BatchSchemaSuggestion> {
  return trackSchemaWrite(
    projectContextId,
    (async () => {
      const query = new URLSearchParams({ projectContextId })
      const suggestion = batchSchemaSuggestionResponseSchema.parse(
        await read(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/apply?${query}`, {
          method: 'POST',
          headers: { accept: 'application/json' },
          signal,
        }),
      ).batchSchemaSuggestion
      notifySchemaMutation({
        projectContextId,
        kind: 'created',
        extractionSchemaId: suggestion.savedSchema?.extractionSchemaId,
        schemaRevisionId: suggestion.savedSchema?.schemaRevisionId,
      })
      return suggestion
    })(),
  )
}

/** Stops the suggestion's running attempt: it then reads as interrupted, to be tried again. */
export async function stopBatchSchemaSuggestion(
  projectContextId: string,
  batchSchemaSuggestionId: string,
  signal?: AbortSignal,
): Promise<BatchSchemaSuggestion> {
  const query = new URLSearchParams({ projectContextId })
  return batchSchemaSuggestionResponseSchema.parse(
    await read(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/stop?${query}`, {
      method: 'POST',
      headers: { accept: 'application/json' },
      signal,
    }),
  ).batchSchemaSuggestion
}

/** Starts the attempt after `expectedAttempt` over every surviving pin. Repeating the POST (an uncertain answer)
 *  returns that same successor rather than starting another; an older attempt answers 409 attempt_conflict. */
export async function retryBatchSchemaSuggestion(
  projectContextId: string,
  batchSchemaSuggestionId: string,
  expectedAttempt: number,
  expectedModels: string,
  signal?: AbortSignal,
): Promise<BatchSchemaSuggestion> {
  const query = new URLSearchParams({ projectContextId })
  await ensureModelKeysSent()
  return batchSchemaSuggestionResponseSchema.parse(
    await read(`/api/batch-schema-suggestions/${batchSchemaSuggestionId}/retry?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(batchSchemaSuggestionRetryRequestSchema.parse({ expectedAttempt, expectedModels })),
      signal,
    }),
  ).batchSchemaSuggestion
}
