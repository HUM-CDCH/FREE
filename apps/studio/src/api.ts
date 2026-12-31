import { authenticatedFetch } from './auth/authenticatedFetch.ts'
import { ensureModelKeysSent } from './modelKeys/modelKeyHandoff'
import type { FieldNote, RecordScope } from 'extraction/schema'
import { isRecord } from '../shared/template'
import { schemaEditResponseSchema, type SchemaEditResponse } from '../shared/schemaEdit.contract'
import { schemaChatReplySchema, type ChatHistory, type ChatView, type ChatWhere, type SchemaChatReply } from '../shared/schemaChat.contract'
import { resultCorrectionProposalSchema, type ResultCorrectionProposal } from '../shared/resultCorrection.contract'
import {
  extractionRequestSchema,
  extractionAttemptSchema,
  extractionReadResponseSchema,
  extractionModelListingSchema,
  type ExtractionRequestInput,
  type ExtractionAttempt,
  type ExtractionModelListing,
} from '../shared/extraction.contract'
import { ingestionModelListingSchema, type IngestionModelListing } from '../shared/modelConfig.contract'
import { fieldNoteSchema, modelOperationListingSchema, type ModelOperation } from '../shared/modelOperation.contract'
import { sourceCoverageSchema, type SourceCoverage } from '../shared/schemaSuggestionSource.contract'

export const API_BASE = '/api'

type TemplateOptions = {
  instruction?: string
}

export type SourceModelContext = {
  projectContextId: string
  sourceRepresentationRevisionId: string
}

export type SchemaModelContext = {
  projectContextId: string
  extractionSchemaId: string
  schemaRevisionId: string
  sourceRepresentationRevisionId?: string
}

/** `fieldDescriptions` are the template's scalar field notes; `sourceCoverage` is what the model read of the source,
 *  null when the outcome did not record it. */
export type SchemaDone = {
  template: unknown
  fieldDescriptions: FieldNote[]
  raw: string
  pages: number | null
  sourceCoverage: SourceCoverage | null
}

export function decodeSchemaDone(data: unknown): SchemaDone {
  if (!isRecord(data) || !('template' in data)) {
    throw new Error("generate_schema: response missing 'template' — API contract drift?")
  }
  const sourceCoverage = sourceCoverageSchema.nullable().safeParse(data.sourceCoverage ?? null)
  if (!sourceCoverage.success) throw new Error("generate_schema: invalid 'sourceCoverage' — API contract drift?")
  const fieldDescriptions = fieldNoteSchema.array().safeParse(data.fieldDescriptions ?? [])
  if (!fieldDescriptions.success) throw new Error("generate_schema: invalid 'fieldDescriptions' — API contract drift?")
  return {
    ...(data as Omit<SchemaDone, 'sourceCoverage' | 'fieldDescriptions'>),
    fieldDescriptions: fieldDescriptions.data,
    sourceCoverage: sourceCoverage.data,
  }
}

async function readError(response: Response): Promise<{ code: string; message: string; details: unknown } | null> {
  const body = await response.json().catch(() => null)
  const error = isRecord(body) && isRecord(body.error) ? body.error : null
  return error && typeof error.code === 'string' && typeof error.message === 'string'
    ? { code: error.code, message: error.message, details: error.details }
    : null
}

async function readErrorDetail(response: Response): Promise<string> {
  const error = await readError(response)
  return error ? `${error.code}: ${error.message}` : ''
}

const REPEAT_DELAYS_MS = [1_000, 2_000, 4_000] as const
/** Studio's own codes that still leave the outcome unknown; every other Studio error is a confirmed failure. */
const UNCERTAIN_CODES: ReadonlySet<string> = new Set(['persistence_unavailable', 'operation_pending'])

async function uncertain(response: Response): Promise<boolean> {
  if (response.status !== 502 && response.status !== 503 && response.status !== 504) return false
  const body: unknown = await response.clone().json().catch(() => null)
  const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined
  return typeof code !== 'string' || UNCERTAIN_CODES.has(code)
}

/** Waits for `promise` unless `signal` aborts first; the promise itself runs on (a shared key handoff serves others). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
}

/**
 * A POST that starts model work under a client-minted ID (spec, *Browser*). Studio replays the same ID, so after a
 * network failure, or a 502/503/504 that is not one of Studio's confirmed failures, the outcome is unknown and the same
 * request goes again — at most three more times, 1, 2 and 4 s apart. The keys go first each time: a Studio restart
 * that cut the connection also emptied its copy. An abort ends it; a confirmed failure comes back as it is, and a new
 * user action — "try again" included — mints a new ID instead.
 */
export async function repeatableModelPost(
  path: string,
  body: () => BodyInit,
  init: { headers?: HeadersInit; signal?: AbortSignal } = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    init.signal?.throwIfAborted()
    await abortable(ensureModelKeysSent(), init.signal)
    init.signal?.throwIfAborted()
    const last = attempt === REPEAT_DELAYS_MS.length
    try {
      const streamed = await authenticatedFetch(`${API_BASE}${path}`, { method: 'POST', headers: init.headers, body: body(), signal: init.signal })
      // The body is read here so a connection dropped after the headers is repeated too; a body that arrived but does
      // not parse is the caller's terminal failure.
      const text = await streamed.text()
      const response = new Response(text === '' ? null : text, { status: streamed.status, statusText: streamed.statusText, headers: streamed.headers })
      if (last || !(await uncertain(response))) return response
    } catch (error) {
      if (init.signal?.aborted || last) throw error
    }
    await pause(REPEAT_DELAYS_MS[attempt]!, init.signal)
  }
}

/** The scope's generations and edit proposals, newest first: what a reloaded page restores from (spec, *Browser*). */
export async function listModelOperations(
  scope: { projectContextId: string; extractionSchemaId: string | null },
  signal?: AbortSignal,
): Promise<ModelOperation[]> {
  const query = new URLSearchParams({ projectContextId: scope.projectContextId })
  if (scope.extractionSchemaId !== null) query.set('extractionSchemaId', scope.extractionSchemaId)
  return modelOperationListingSchema.parse(await requestJson(`/model-operations?${query}`, 'GET', null, signal)).operations
}

/** Stops a model operation (a user's Stop, or Discard of a proposal): 204 and 404 both mean it is not running. */
export async function deleteModelOperation(
  workflowId: string,
  intent?: { discardNoteRewritesFor: string } | { stopOnly: true },
): Promise<void> {
  const query = !intent ? '' : 'stopOnly' in intent
    ? '?stopOnly=1'
    : `?discardNoteRewritesFor=${encodeURIComponent(intent.discardNoteRewritesFor)}`
  const response = await authenticatedFetch(`${API_BASE}/model-operations/${encodeURIComponent(workflowId)}${query}`, { method: 'DELETE' })
  if (response.ok || response.status === 404) return
  throw new ApiRequestError(
    (await readErrorDetail(response)) || `Could not stop ${workflowId} (HTTP ${response.status})`,
    response.status,
  )
}

/** A model POST: the keys go first and an uncertain answer is repeated under the same operation ID. */
async function postModelForm<T>(
  endpoint: string,
  form: FormData,
  decode: (data: unknown) => T,
  signal?: AbortSignal,
  expectedModels?: string,
): Promise<T> {
  if (expectedModels !== undefined) form.append('expected_models', expectedModels)
  const response = await repeatableModelPost(endpoint, () => form, { headers: { accept: 'application/json' }, signal })
  if (!response.ok) {
    const detail = await readErrorDetail(response)
    throw new Error(detail || `Request to ${endpoint} failed (HTTP ${response.status})`)
  }
  return decode(await response.json())
}

// ---------- request wrappers ----------

/** The acknowledged revision a generation starts from; null for a first generation. */
export type SchemaBase = { extractionSchemaId: string; schemaRevisionId: string }

export async function requestSchema(
  context: SourceModelContext,
  signal: AbortSignal | undefined,
  options: TemplateOptions & { operationId: string; base: SchemaBase | null; recordScope?: RecordScope | null; expectedModels?: string },
): Promise<Pick<SchemaDone, 'template' | 'fieldDescriptions' | 'sourceCoverage'>> {
  const form = new FormData()
  form.append('project_context_id', context.projectContextId)
  form.append(
    'source_representation_revision_id',
    context.sourceRepresentationRevisionId,
  )
  if (options.instruction?.trim())
    form.append('instruction', options.instruction.trim())
  // The operation ID makes the POST repeatable; the base tells a reloaded page whether the result may still be saved.
  form.append('operation_id', options.operationId)
  // Chosen before the suggestion, Article or Catalog says what one record of the template is.
  if (options.recordScope) form.append('record_scope', options.recordScope)
  if (options.base) {
    form.append('extraction_schema_id', options.base.extractionSchemaId)
    form.append('base_schema_revision_id', options.base.schemaRevisionId)
  }

  const done = await postModelForm('/generate_schema', form, decodeSchemaDone, signal, options.expectedModels)
  return { template: done.template, fieldDescriptions: done.fieldDescriptions, sourceCoverage: done.sourceCoverage }
}

/** A chat message before the first schema: a question's answer, or `instruction` for a message kept for generation. */
export async function requestSchemaChat(
  context: SourceModelContext,
  message: string,
  signal: AbortSignal | undefined,
  operationId: string,
  history: ChatHistory = [],
  offer: string | null = null,
  expectedModels?: string,
): Promise<SchemaChatReply> {
  const form = new FormData()
  form.append('project_context_id', context.projectContextId)
  form.append('source_representation_revision_id', context.sourceRepresentationRevisionId)
  form.append('message', message)
  // The whole conversation before the message goes with it, so a follow-up can refer to it.
  if (history.length) form.append('history', JSON.stringify(history))
  // What the chat offers beside the message, which a "yes" or a "no" answers.
  if (offer) form.append('offer', offer)
  // The operation ID makes the POST repeatable.
  form.append('operation_id', operationId)
  return postModelForm('/schema_chat', form, (data) => schemaChatReplySchema.parse(data), signal, expectedModels)
}

/** A chat message that corrects particular values of a result (ADR 0035): the changes proposed for one snapshot, the
 *  one named or else the latest. Nothing is saved. */
export async function requestResultCorrections(
  target: { extractionId: string; snapshotVersion: number | null },
  message: string,
  signal: AbortSignal | undefined,
  operationId: string,
  history: ChatHistory = [],
  /** Where the message was said (ADR 0043). */
  view: ChatView | null = null,
  expectedModels?: string,
): Promise<ResultCorrectionProposal> {
  const form = new FormData()
  form.append('extraction_id', target.extractionId)
  if (view) form.append('view', view)
  if (target.snapshotVersion !== null) form.append('snapshot_version', String(target.snapshotVersion))
  form.append('message', message)
  if (history.length) form.append('history', JSON.stringify(history))
  // The operation ID makes the POST repeatable.
  form.append('operation_id', operationId)
  return postModelForm('/result_chat', form, (data) => resultCorrectionProposalSchema.parse(data), signal, expectedModels)
}

/** Thrown when a JSON endpoint (an Extraction, or a model listing) answers with an HTTP error status. */
export class ApiRequestError extends Error {
  readonly status: number
  /** The server's error code (`{ error: { code } }`), when it sent one. */
  readonly code: string | null
  /** The server's `{ error: { details } }`, unvalidated. */
  readonly details: unknown

  constructor(message: string, status: number, code: string | null = null, details?: unknown) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.code = code
    this.details = details
  }
}

async function requestJson(
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await authenticatedFetch(`${API_BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
    signal,
  })
  if (!response.ok) {
    const error = await readError(response)
    throw new ApiRequestError(
      error ? `${error.code}: ${error.message}` : `Request to ${path} failed (HTTP ${response.status})`,
      response.status,
      error?.code ?? null,
      error?.details,
    )
  }
  return response.json()
}

/** The kei-exp deployment's extraction models, the roles each may take and its default per role: what a run's
 *  Extraction Model Choice picks from. */
export async function readExtractionModels(signal?: AbortSignal): Promise<ExtractionModelListing> {
  return extractionModelListingSchema.parse(
    await requestJson('/extraction-models', 'GET', null, signal),
  )
}

/** kei's OCR and layout models, whether its OCR server serves each now, and its default per role: what the
 *  researcher's Ingestion Model Choice picks from. */
export async function readIngestionModels(signal?: AbortSignal): Promise<IngestionModelListing> {
  return ingestionModelListingSchema.parse(
    await requestJson('/ingestion-models', 'GET', null, signal),
  )
}

export async function requestExtraction(
  input: ExtractionRequestInput,
  signal?: AbortSignal,
): Promise<ExtractionAttempt> {
  const request = extractionRequestSchema.parse(input)
  return extractionAttemptSchema.parse(
    await requestJson('/extractions', 'POST', request, signal),
  )
}

/** Reads one durable Extraction's pins, lifecycle and latest finalized cut. */
export async function readExtraction(
  extractionId: string,
  signal?: AbortSignal,
) {
  return extractionReadResponseSchema.parse(
    await requestJson(`/extractions/${extractionId}`, 'GET', null, signal),
  )
}

function decodeSchemaEdit(data: unknown): SchemaEditResponse {
  const parsed = schemaEditResponseSchema.safeParse(data)
  if (!parsed.success) throw new Error('edit_schema: invalid response — API contract drift?')
  return parsed.data
}

export async function requestSchemaEdit(
  context: SchemaModelContext,
  instruction: string,
  signal: AbortSignal | undefined,
  operationId: string,
  history: ChatHistory = [],
  offer: string | null = null,
  /** A template change the chat already decided on (ADR 0037): proposed as it is, never read as a message first. */
  direct = false,
  /** Where the message was said (ADR 0040), which settles a message that could change the template or the results. */
  where: ChatWhere | null = null,
  expectedModels?: string,
): Promise<SchemaEditResponse> {
  const form = new FormData()
  form.append('project_context_id', context.projectContextId)
  form.append('extraction_schema_id', context.extractionSchemaId)
  form.append('schema_revision_id', context.schemaRevisionId)
  if (context.sourceRepresentationRevisionId)
    form.append(
      'source_representation_revision_id',
      context.sourceRepresentationRevisionId,
    )
  form.append('instruction', instruction)
  if (history.length) form.append('history', JSON.stringify(history))
  if (offer) form.append('offer', offer)
  if (direct) form.append('direct', 'true')
  if (where) {
    form.append('view', where.view)
    if (where.results) form.append('results', 'true')
  }
  // The operation ID makes the POST repeatable and names the proposal a reloaded page can reopen.
  form.append('operation_id', operationId)
  return postModelForm('/edit_schema', form, decodeSchemaEdit, signal, expectedModels)
}
