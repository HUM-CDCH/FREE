import { z } from 'zod'
import { chatRequestActionSchema } from './schemaChat.contract.js'
import {
  isAllowedValues,
  NON_STRING_SCALAR_FIELD_TYPES,
  SCALAR_FIELD_TYPES,
} from 'extraction/allowed-values'

const NON_STRING_NON_ARRAY_FIELD_TYPES = [...NON_STRING_SCALAR_FIELD_TYPES, 'object'] as const

// Absent or null: leave the field's description as-is (models commonly emit null,
// not omission, for "nothing to set here"). "": clear it. Non-empty: set it — mirrors
// the editor's own description-button convention (descDraft.trim() || undefined).
const descriptionEditSchema = z.string().nullish()

// Absent or null: leave allowed values as-is. []: clear the constraint back to free
// text. 2+: pin the field to that closed set — same rule the editor's own form enforces.
const allowedValuesEditSchema = z
  .array(z.string().trim().min(1))
  .refine((values) => values.length === 0 || isAllowedValues(values), {
    message: 'Allowed values need at least 2 entries, or none to clear the constraint.',
  })
  .nullish()

const fieldEditBase = {
  name: z.string().trim().min(1),
  removed: z.boolean(),
  description: descriptionEditSchema,
}

export const fieldEditSchema = z.union([
  z.object({ ...fieldEditBase, type: z.literal('string'), allowedValues: allowedValuesEditSchema }).strict(),
  z.object({ ...fieldEditBase, type: z.enum(NON_STRING_NON_ARRAY_FIELD_TYPES) }).strict(),
  z.object({
    ...fieldEditBase,
    type: z.literal('array'),
    itemType: z.enum(SCALAR_FIELD_TYPES).nullable(),
  }).strict(),
])
export type FieldEdit = z.infer<typeof fieldEditSchema>

const additionBase = {
  path: z.array(z.string().trim().min(1)).min(1),
  description: descriptionEditSchema,
}

export const schemaAdditionSchema = z.union([
  z.object({ ...additionBase, type: z.literal('string'), allowedValues: allowedValuesEditSchema }).strict(),
  z.object({ ...additionBase, type: z.enum(NON_STRING_NON_ARRAY_FIELD_TYPES) }).strict(),
  z.object({
    ...additionBase,
    type: z.literal('array'),
    itemType: z.enum(SCALAR_FIELD_TYPES).nullable(),
  }).strict(),
])
export type SchemaAddition = z.infer<typeof schemaAdditionSchema>

export const schemaEditIssueSchema = z.object({
  kind: z.enum(['missing', 'invalid', 'unknown-key']),
  key: z.string(),
}).strict()
export type SchemaEditIssue = z.infer<typeof schemaEditIssueSchema>

export const proposedSchemaEditSchema = z.object({
  status: z.literal('proposed'),
  fields: z.record(z.string(), fieldEditSchema),
  additions: z.array(schemaAdditionSchema),
  issues: z.array(schemaEditIssueSchema),
  recordDescription: z.string().trim().min(1).max(1_000).optional(),
}).strict()
export type ProposedSchemaEdit = z.infer<typeof proposedSchemaEditSchema>

export const schemaEditResponseSchema = z.discriminatedUnion('status', [
  proposedSchemaEditSchema,
  /** The chat message asked a question instead of a change: its answer, and no proposal. */
  z.object({ status: z.literal('answered'), answer: z.string() }).strict(),
  /** The chat message asked Studio to make the template again, run the extraction or go ahead with what the chat
   *  offered, instead of a change (ADR 0034): Studio does what its state allows, and nothing is proposed or run here.
   *  `focus` is what a template asked for should hold; outputs from before it have none. */
  z.object({
    status: z.literal('requested'),
    action: chatRequestActionSchema,
    focus: z.string().nullable().optional(),
    correctionToken: z.string().min(1).optional(),
    generateToken: z.string().min(1).optional(),
    extractToken: z.string().min(1).optional(),
  }).strict(),
  /** The chat message only declined what was offered and asked for nothing else: nothing is proposed or run. */
  z.object({ status: z.literal('declined') }).strict(),
  z.object({ status: z.literal('refused'), message: z.string() }).strict(),
  z.object({ status: z.literal('failed'), message: z.string() }).strict(),
])
export type SchemaEditResponse = z.infer<typeof schemaEditResponseSchema>
