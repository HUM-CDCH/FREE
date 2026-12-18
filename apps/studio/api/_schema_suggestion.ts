import type { DocumentInput } from './_document.js'
import { schemaSourceExcerpts } from './_schema.js'
import { ApiError } from './_http.js'
import { traceModelCall } from '../server/tracing.js'
import {
  executeSchemaSuggestion,
  resolveModelTarget,
  type DocumentContentPart,
  type ModelCaller,
  type ModelDependencies,
} from './_model_execution.js'
import type { ExecutionTarget } from './_provider.js'
import type { SourceCoverage } from '../shared/schemaSuggestionSource.contract.js'
import type { RecordScope, SchemaDefinition } from 'extraction/schema'
import {
  asSuggestion, MERGE_INSTRUCTION, modelSuggestedDefinition, readSchemaResponse, schemaRequest,
  SOURCE_SUGGESTION_INSTRUCTION, unionInstruction, type SuggestedSchema,
} from './_schema_suggestion_core.js'

export type { SuggestedSchema } from './_schema_suggestion_core.js'
export { answerOf } from './_schema_chat_core.js'

export type SchemaModelInput = {
  readonly document: DocumentInput
  readonly instruction: string
  /** A suggestion's sidecar sets scalar notes; an edit's sets or clears any field's (`withFieldDescriptions`). */
  readonly edit?: true
  /** The Markdown is one window of the source (see `schemaSourceWindows`): send it as it is, never excerpted. */
  readonly window?: boolean
  readonly temperature?: number
  readonly signal?: AbortSignal
  /** The Record Scope chosen before the suggestion: what one root record is (`recordScopeGuidance`). */
  readonly recordScope?: RecordScope | null
}

async function documentContentParts(document: DocumentInput): Promise<{
  readonly parts: readonly DocumentContentPart[]
  readonly pages: number | null
}> {
  if (!document.markdown) {
    throw new ApiError(400, 'invalid_request', "No document content: provide 'document_markdown'")
  }
  return { parts: [{ type: 'text', text: document.markdown }], pages: document.pages }
}

/** Complete single-source suggestion: prepare source, resolve route, call model, interpret the schema. The result
 *  declares what of the source the model received (`sourceCoverage`). */
export function generateSchemaWithModel(...call: Parameters<typeof suggestSchema>): ReturnType<typeof suggestSchema> {
  return traceModelCall('schema-suggestion', () => suggestSchema(...call), (result) => result.template)
}

type SchemaSuggested = {
  readonly template: Record<string, unknown>
  readonly fieldDescriptions?: unknown
  readonly raw: string
  readonly pages: number | null
  readonly sourceCoverage: SourceCoverage
}

async function suggestSchema(
  caller: ModelCaller,
  input: SchemaModelInput,
  target?: ExecutionTarget,
  dependencies: ModelDependencies = {},
): Promise<SchemaSuggested> {
  const resolved = await resolveModelTarget('schema-suggestion', input.temperature, target, caller, dependencies)
  return suggestOnRoute(resolved, input, dependencies)
}

/** One Schema Suggestion request on a resolved route: a new schema, or with `edit` the revised one. A chat message's
 *  intent is read before it (`classifyChatMessage`), so this request only ever returns a schema. */
export async function suggestOnRoute(
  resolved: ExecutionTarget,
  { document, instruction, edit, window, temperature, signal, recordScope }: SchemaModelInput,
  dependencies: ModelDependencies = {},
): Promise<SchemaSuggested> {
  const excerpts = document.markdown && !window ? schemaSourceExcerpts(document.markdown, document.pageSpans) : null
  const documentParts = await documentContentParts({ ...document, markdown: excerpts ? excerpts.text : document.markdown })
  const generated = await executeSchemaSuggestion(resolved, {
    ...schemaRequest(instruction, recordScope, edit),
    documentParts: documentParts.parts,
    temperature,
    signal,
  }, dependencies.fetch)
  const output = await readSchemaResponse(generated.response)
  return {
    ...output,
    raw: generated.response,
    pages: documentParts.pages ?? document.pages,
    sourceCoverage: excerpts?.sourceCoverage ?? { complete: true },
  }
}

/**
 * One request of `reduceSchemas`: combine labelled schemas already within one request's length into one template —
 * the `union` of one Source Document's window suggestions, or the `intersection` (common fields) of several documents'.
 */
export async function combineSchemas(
  caller: ModelCaller,
  mode: 'union' | 'intersection',
  text: string,
  signal: AbortSignal,
  generate: typeof generateSchemaWithModel = generateSchemaWithModel,
  temperature?: number,
  recordScope?: RecordScope | null,
): Promise<SuggestedSchema> {
  const generated = await generate(caller, {
    document: { markdown: text, pages: null },
    instruction: mode === 'union' ? unionInstruction(recordScope) : MERGE_INSTRUCTION,
    window: true,
    ...(temperature === undefined ? {} : { temperature }),
    ...(recordScope ? { recordScope } : {}),
    signal,
  })
  return asSuggestion(generated)
}

/** Batch call on one window of a source (`schemaSourceWindows`); unlike single generation, the result must be an
 *  editable batch definition. */
export async function suggestBatchSource(
  caller: ModelCaller,
  window: string,
  signal: AbortSignal,
  generate: typeof generateSchemaWithModel = generateSchemaWithModel,
): Promise<SchemaDefinition> {
  const generated = await generate(caller, {
    document: { markdown: window, pages: null },
    instruction: SOURCE_SUGGESTION_INSTRUCTION,
    window: true,
    signal,
  })
  return modelSuggestedDefinition(asSuggestion(generated))
}

/** `combineSchemas` for batch definitions: the combination must be an editable batch definition too. */
export async function combineBatchSchemas(
  caller: ModelCaller,
  mode: 'union' | 'intersection',
  text: string,
  signal: AbortSignal,
  generate: typeof generateSchemaWithModel = generateSchemaWithModel,
): Promise<SchemaDefinition> {
  return modelSuggestedDefinition(await combineSchemas(caller, mode, text, signal, generate))
}
