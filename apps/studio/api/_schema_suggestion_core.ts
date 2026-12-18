import { parseBatchSuggestionDefinition, templateToSchemaDefinition, type FieldNote, type RecordScope, type SchemaDefinition } from 'extraction/schema'
import { ApiError } from './_http.js'
import { schemaPrompt } from './_schema.js'
import { parseSchemaEditOutput, schemaEditPrompt, suggestedFieldNotes } from './_schema_edit_output.js'

/** A suggested compact template with the scalar field notes it cannot hold (`suggestedFieldNotes`). */
export type SuggestedSchema = {
  readonly template: Record<string, unknown>
  readonly fieldDescriptions: readonly FieldNote[]
}

const SUGGEST_SYSTEM_INSTRUCTIONS =
  'Propose a compact extraction schema grounded in the supplied source document. ' +
  'Return only one JSON object containing schema fields and type tokens, with no extracted values, Markdown, or commentary.'

const EDIT_SYSTEM_INSTRUCTIONS =
  'Revise the researcher\'s extraction schema. Return only one JSON object, with no Markdown or commentary: ' +
  'the complete compact schema in "template" and field note edits in "fieldDescriptions", with no extracted values.'

export const SOURCE_SUGGESTION_INSTRUCTION =
  'Suggest reusable extraction fields for this Source Document. FREE records Evidence and its locations itself, so suggest only fields that describe the content of the researcher\'s records.'
const DEFINITIONS =
  ' Give every kept field one definition, taken or combined from the supplied ones, in its group\'s "_description" or in "fieldDescriptions".'
export const MERGE_INSTRUCTION =
  'Return one compact Extraction Schema containing only fields present in every supplied Source Document suggestion. Do not include extracted values, alternatives or merge notes; FREE records Evidence and its locations itself, so keep only fields that describe the content of the researcher\'s records.' + DEFINITIONS

/** A Catalog's root record is one of the many the document holds; otherwise it is the whole document. */
export const unionInstruction = (recordScope: RecordScope | null | undefined) =>
  'Return one compact Extraction Schema for one Source Document from the supplied schemas, each suggested from one part of it: keep every field found in any of them, folding fields that name the same thing into one field of one supported shape, and write one _description that defines ' +
  (recordScope === 'records' ? 'one of the many records the document holds, and how to tell where each begins' : 'a complete root record of the whole document') +
  '. Do not include extracted values, alternatives or merge notes; FREE records Evidence and its locations itself, so keep only fields that describe the content of the researcher\'s records.' + DEFINITIONS

export function schemaRequest(instruction: string, recordScope?: RecordScope | null, edit = false) {
  return {
    instructions: edit ? EDIT_SYSTEM_INSTRUCTIONS : SUGGEST_SYSTEM_INSTRUCTIONS,
    guidance: edit ? schemaEditPrompt(instruction) : schemaPrompt(instruction, recordScope),
  }
}

export async function readSchemaResponse(response: string) {
  const output = await parseSchemaEditOutput(response)
  const parsed = output.template
  if (typeof parsed._description !== 'string' || parsed._description.trim().length === 0)
    throw new ApiError(502, 'invalid_model_output', 'The generated Extraction Schema has no root record description.')
  return output
}

export function asSuggestion(output: { template: Record<string, unknown>; fieldDescriptions?: unknown }): SuggestedSchema {
  return { template: output.template, fieldDescriptions: suggestedFieldNotes(output.fieldDescriptions) }
}

export function modelSuggestedDefinition({ template, fieldDescriptions }: SuggestedSchema): SchemaDefinition {
  try {
    return parseBatchSuggestionDefinition(templateToSchemaDefinition(template, fieldDescriptions))
  } catch (error) {
    throw new ApiError(502, 'invalid_model_output',
      error instanceof Error ? error.message : 'The model returned an invalid Schema Suggestion.')
  }
}
