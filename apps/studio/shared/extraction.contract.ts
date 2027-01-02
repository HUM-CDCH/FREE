import { z } from 'zod'
import { activeSettingsSchema, extractionMethodIntentSchema } from 'extraction/extraction-method'
import {
  extractionModelChoiceSchema,
  extractionModelKeySchema,
} from './modelConfig.contract.js'

export { extractionModelChoiceSchema, type ExtractionModelChoice } from './modelConfig.contract.js'

export const extractionStrategySchema = z.enum(['ARTICLE', 'CATALOG'])
export type ExtractionStrategy = z.infer<typeof extractionStrategySchema>

const requestUuid = z.uuid().transform((value) => value.toLowerCase())


/** Fields reads the page images. Reasoning independently checks derived values on the same pages.
 *  Saved text methods keep their original division of work. */
export const extractionModelRoleSchema = z.enum(['fields', 'reasoning'])
export type ExtractionModelRole = z.infer<typeof extractionModelRoleSchema>

const extractionDefaultsSchema = z.object({ fields: extractionModelKeySchema, reasoning: extractionModelKeySchema }).strict()

/** The deployment defaults apply to PDF reading. Historical text selections can have different defaults. */
export const extractionModelListingSchema = z
  .object({
    defaults: extractionDefaultsSchema,
    textDefaults: extractionDefaultsSchema.optional(),
    models: z.array(
      z
        .object({
          key: extractionModelKeySchema,
          repo: z.string().min(1),
          roles: z.array(extractionModelRoleSchema),
          reachable: z.boolean(),
          images: z.boolean().optional(),
          serving: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()
export type ExtractionModelListing = z.infer<typeof extractionModelListingSchema>

/** Only new starts use this boundary. Stored attempts and pending edits can name historical readers. */
export const startMethodSchema = extractionMethodIntentSchema.refine(({ settings }) => 'reader' in settings, {
  path: ['settings'],
  message: 'New extractions read PDF pages. Refresh the extraction method and try again.',
})

export const extractionRequestSchema = z
  .object({
    id: requestUuid,
    sourceRepresentationRevisionId: requestUuid,
    schemaRevisionId: requestUuid,
    strategy: extractionStrategySchema,
    /** The saved method the start view showed: the Extraction Model Choice and this strategy's settings. Admission
     *  refuses it when the account's saved method changed since, and pins it otherwise. */
    method: startMethodSchema,
    /** The page the researcher was reading when Run was clicked (one-based): the order kei reads records in, never
     *  which records. Absent when the view names none. */
    startPage: z.number().int().positive().optional(),
    restart: z.object({ extractionId: requestUuid, expectedVersion: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict()

export type ExtractionRequestInput = z.input<typeof extractionRequestSchema>

/** A named immutable result/decision cut of a durable Extraction. */
export const finalizedReviewSchema = z
  .object({ snapshotVersion: z.number().int().positive(), feedbackVersion: z.number().int().nonnegative(), createdAt: z.iso.datetime() })
  .strict()
export type FinalizedReview = z.infer<typeof finalizedReviewSchema>

/** The durable lifecycle a coordination head reports (ADR 0017). */
export const extractionExecutionStatusSchema = z.enum(['QUEUED', 'RUNNING', 'PAUSING', 'PAUSED', 'STOPPING', 'STOPPED', 'COMPLETED', 'FAILED'])
export type ExtractionExecutionStatus = z.infer<typeof extractionExecutionStatusSchema>

/**
 * One durable Extraction: its pins, its lifecycle and its latest finalized cut. Saved values, decisions, history and
 * exports are read through `/api/extractions/{id}/durable`.
 */
export const extractionAttemptSchema = z
  .object({
    extractionId: z.uuid(),
    sourceDocumentId: z.uuid(),
    sourceRepresentationRevisionId: z.uuid(),
    schemaRevisionId: z.uuid(),
    strategy: extractionStrategySchema,
    /** The admitted Extraction Model Choice; null when every role kept kei-exp's deployment default. */
    requestedModels: extractionModelChoiceSchema.nullable(),
    /** The settings admitted with the Extraction. */
    requestedSettings: activeSettingsSchema,
    executionStatus: extractionExecutionStatusSchema,
    /** The latest finalization of any of its cuts; later work stays separate and live inspection shows the live cut. */
    finalizedReview: finalizedReviewSchema.nullable(),
    batchExtractionId: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict()


export type ExtractionAttempt = z.infer<typeof extractionAttemptSchema>

/** `GET /api/extractions/{id}`: one durable Extraction. */
export const extractionReadResponseSchema = z.object({ extraction: extractionAttemptSchema }).strict()
