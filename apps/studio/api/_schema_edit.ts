import type { SchemaEditResponse } from '../shared/schemaEdit.contract.js'
import type {
  ResearcherProjectStore,
  SchemaRevisionRecord,
  SchemaSource,
} from '../../../packages/db/src/project-store.js'
import { PROJECT_CHAT_TEXT_LIMIT } from '../shared/chatHistory.js'
import { canonicalUuidSchema } from '../shared/projectContext.contract.js'
import {
  type SchemaDefinition,
} from 'extraction/schema'
import type { ModelCaller } from './_model_execution.js'
import { generateSchemaWithModel } from './_schema_suggestion.js'
import { respondToSchemaEdit } from './_schema_chat.js'
import {
  buildSchemaEditProposal,
  duplicateFieldRefusal,
  NO_EDIT_SOURCE,
  SCHEMA_EDIT_FAILED,
  schemaChatContext,
  schemaRevisionInstruction,
} from './_schema_edit_core.js'
import { CHAT_OFFER_LIMIT, chatHistorySchema, chatViewSchema, type ChatHistory, type ChatWhere } from '../shared/schemaChat.contract.js'
import { ApiError, persistenceUnavailable } from './_http.js'

export {
  buildSchemaEditProposal,
  NO_EDIT_SOURCE,
  SCHEMA_EDIT_FAILED,
  schemaChatContext,
  schemaEditBetween,
  schemaRevisionInstruction,
  withoutNotes,
} from './_schema_edit_core.js'

type SchemaEditOptions = {
  /** Whose configuration the model call resolves. */
  caller: ModelCaller
  temperature?: number
  /** The browser's request: when it goes away the model call, and any wait for a key, ends. */
  signal?: AbortSignal
  generate?: typeof generateSchemaWithModel
  /** A chat message may ask a question instead: answer it (`answered`) rather than propose a change. */
  answerable?: boolean
  respond?: typeof respondToSchemaEdit
  /** The chat before this message, oldest first, which the model reads with it. */
  history?: ChatHistory
  /** What the chat offered beside the message: its step's title and question (ADR 0034). */
  offer?: string | null
  /** Where the message was said: the view, and whether a result with values to change is shown (ADR 0040). */
  where?: ChatWhere | null
}

export { parseSchemaNodes } from 'extraction/schema'

type SourceContextStore = Pick<
  ResearcherProjectStore,
  'getSourceRepresentation'
>

type SchemaRevisionStore = Pick<
  ResearcherProjectStore,
  'getSchemaRevision'
>

export function formContextIdentity(form: FormData, name: string): string {
  const value = form.get(name)
  if (typeof value !== 'string' || !canonicalUuidSchema.safeParse(value).success)
    throw new ApiError(
      422,
      'invalid_request',
      `${name} must be a canonical lowercase UUID.`,
    )
  return value
}

/** The owner check for a source revision, without reading its package: the Source Document it belongs to. The
 *  workflow reads the Markdown itself, outside history (spec, *What DBOS history holds*). */
export async function ownedSourceScope(
  store: SourceContextStore,
  projectContextId: string,
  sourceRepresentationRevisionId: string,
): Promise<{ sourceDocumentId: string }> {
  const descriptor = await store
    .getSourceRepresentation(projectContextId, sourceRepresentationRevisionId)
    .catch((cause) => {
      throw persistenceUnavailable(cause)
    })
  if (!descriptor)
    throw new ApiError(
      404,
      'not_found',
      'Project model context was not found.',
    )
  return { sourceDocumentId: descriptor.sourceDocumentId }
}

export function formChatMessage(form: FormData, name: 'instruction' | 'message'): string {
  const value = form.get(name)
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'invalid_request', `${name} is required`)
  // Multipart converts line feeds from the composer to CRLF on the wire.
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length > PROJECT_CHAT_TEXT_LIMIT)
    throw new ApiError(422, 'invalid_request', `Messages can be at most ${PROJECT_CHAT_TEXT_LIMIT.toLocaleString('en-US')} characters.`)
  return text
}

/** The form's `history`: the chat before the message, as JSON (422 when malformed); none when absent. */
export function formChatHistory(form: FormData): ChatHistory {
  const value = form.get('history')
  if (value === null) return []
  let parsed: unknown
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : null
  } catch {
    parsed = null
  }
  const history = chatHistorySchema.safeParse(parsed)
  if (!history.success) throw new ApiError(422, 'invalid_request', 'history must be a JSON list of chat messages.')
  return history.data
}

/** The form's `offer`: what the chat offered beside the message (its step's title and question); null when absent. */
export function formChatOffer(form: FormData): string | null {
  const value = form.get('offer')
  if (value === null) return null
  if (typeof value !== 'string' || value.length > CHAT_OFFER_LIMIT)
    throw new ApiError(422, 'invalid_request', `offer must be text of at most ${CHAT_OFFER_LIMIT} characters.`)
  return value.trim() || null
}

/** The form's `view` and `results`: where the message was said (ADR 0040); null when no view is named. */
export function formChatWhere(form: FormData): ChatWhere | null {
  const view = form.get('view')
  if (view === null) return null
  const parsed = chatViewSchema.safeParse(view)
  if (!parsed.success) throw new ApiError(422, 'invalid_request', 'view must be chat, template or results.')
  return { view: parsed.data, results: form.get('results') === 'true' }
}

/** A generation's base, when the form names one: both fields or neither (422 otherwise). */
export function optionalSchemaBase(form: FormData): { extractionSchemaId: string; schemaRevisionId: string } | null {
  const hasSchema = form.get('extraction_schema_id') !== null
  const hasRevision = form.get('base_schema_revision_id') !== null
  if (!hasSchema && !hasRevision) return null
  if (hasSchema !== hasRevision)
    throw new ApiError(422, 'invalid_request', 'extraction_schema_id and base_schema_revision_id go together.')
  return {
    extractionSchemaId: formContextIdentity(form, 'extraction_schema_id'),
    schemaRevisionId: formContextIdentity(form, 'base_schema_revision_id'),
  }
}

export async function loadOwnedSchemaRevision(
  store: SchemaRevisionStore,
  projectContextId: string,
  extractionSchemaId: string,
  schemaRevisionId: string,
): Promise<SchemaRevisionRecord> {
  const revision = await store
    .getSchemaRevision(
      projectContextId,
      extractionSchemaId,
      schemaRevisionId,
    )
    .catch((cause) => {
      throw persistenceUnavailable(cause)
    })
  if (!revision)
    throw new ApiError(
      404,
      'not_found',
      'Project model context was not found.',
    )
  return revision
}

/**
 * A schema edit proposal through Schema Suggestion: the model receives the current schema as a template, its field
 * notes and the researcher's change request (with the source, when one is named) and returns the whole revised
 * template with note changes beside it, which are compared with the current tree to give the per-field
 * proposal the researcher reviews.
 */
export async function proposeSchemaEdit(
  definition: SchemaDefinition,
  instruction: string,
  source: SchemaSource | null,
  options: SchemaEditOptions,
): Promise<SchemaEditResponse> {
  const refusal = duplicateFieldRefusal(definition)
  if (refusal) return refusal

  const input = {
    document: source
      ? { pages: null, markdown: source.markdown, pageSpans: source.pageSpans }
      : { pages: null, markdown: NO_EDIT_SOURCE },
    instruction: schemaRevisionInstruction(definition, instruction, options.history),
    edit: true as const,
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    signal: options.signal,
  }
  let template: Record<string, unknown>
  let fieldDescriptions: unknown
  try {
    if (options.answerable) {
      const reply = await (options.respond ?? respondToSchemaEdit)(
        options.caller, input, { message: instruction, context: schemaChatContext(definition), history: options.history ?? [], offer: options.offer ?? null, where: options.where ?? null })
      if ('answer' in reply) return { status: 'answered', answer: reply.answer }
      if ('action' in reply)
        return reply.action === 'none' ? { status: 'declined' } : { status: 'requested', action: reply.action, focus: reply.focus }
      template = reply.template
      fieldDescriptions = reply.fieldDescriptions
    } else {
      const reply = await (options.generate ?? generateSchemaWithModel)(options.caller, input)
      template = reply.template
      fieldDescriptions = reply.fieldDescriptions
    }
  } catch (error) {
    if (error instanceof ApiError && isModelProposalFailure(error)) return SCHEMA_EDIT_FAILED
    throw error
  }
  return buildSchemaEditProposal(definition, template, fieldDescriptions)
}

function isModelProposalFailure(error: ApiError): boolean {
  return error.code === 'invalid_model_output' || error.code === 'model_operation_failed'
}
