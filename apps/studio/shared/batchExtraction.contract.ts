import { z } from 'zod'
import {
  BATCH_EXTRACTION_SELECTION_LIMIT,
  PILOT_BATCH_SELECTION_LIMIT,
} from 'extraction/batch'
import { extractionMethodIntentSchema, settingsFit } from 'extraction/extraction-method'
import { canonicalUuidSchema } from './projectContext.contract.js'
import { extractionStrategySchema, methodRuleIssues } from './extraction.contract.js'

export { BATCH_EXTRACTION_SELECTION_LIMIT, PILOT_BATCH_SELECTION_LIMIT }

/** A durable operation's execution lifecycle, distinct from research review. */
export const projectOperationStatusSchema = z.enum([
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
])

/**
 * A Batch Extraction applies one Schema Revision and one Extraction Strategy to
 * a chosen set of Source Documents. Its members are stored when it opens, so a
 * reader can tell a member that has not run yet from one that produced nothing.
 */
export const batchExtractionRequestSchema = z
  .object({
    projectContextId: canonicalUuidSchema,
    schemaRevisionId: canonicalUuidSchema,
    strategy: extractionStrategySchema,
    force: z.boolean().optional(),
    sourceDocumentIds: z
      .array(canonicalUuidSchema)
      .min(1)
      .max(BATCH_EXTRACTION_SELECTION_LIMIT)
      .refine((ids) => new Set(ids).size === ids.length),
    /** The saved method the start view showed: Article or unified Catalog settings. */
    method: extractionMethodIntentSchema,
  })
  .strict()
  .refine(batchMethodFitsStrategy, {
    path: ['method', 'settings'],
    message: 'The saved settings do not match this Extraction Strategy.',
  })
  .superRefine(methodRuleIssues)

/** A batch's settings are its strategy's: the Article ones or the unified Catalog ones. */
export function batchMethodFitsStrategy(request: {
  strategy: z.output<typeof extractionStrategySchema>
  method: z.output<typeof extractionMethodIntentSchema>
}): boolean {
  return settingsFit(request.strategy, request.method.settings)
}


export const batchExtractionEstimateBasisSchema = z.enum([
  'progress',
  'calibration',
  'fallback',
  'paused',
])
export type BatchExtractionEstimateBasis = z.output<typeof batchExtractionEstimateBasisSchema>

export const batchExtractionLiveEstimateSchema = z
  .object({
    remainingMs: z.number().finite().nonnegative().nullable(),
    estimatedTotalMs: z.number().finite().nonnegative().nullable(),
    queueAheadCount: z.number().int().nonnegative(),
    basis: batchExtractionEstimateBasisSchema,
    computedAt: z.iso.datetime(),
  })
  .strict()
export type BatchExtractionLiveEstimate = z.output<typeof batchExtractionLiveEstimateSchema>

export const batchExtractionEstimateRequestSchema = z
  .object({
    projectContextId: canonicalUuidSchema,
    schemaRevisionId: canonicalUuidSchema,
    sourceDocumentIds: z
      .array(canonicalUuidSchema)
      .min(1)
      .max(BATCH_EXTRACTION_SELECTION_LIMIT)
      .refine((ids) => new Set(ids).size === ids.length),
    strategy: extractionStrategySchema.optional(),
    force: z.boolean().optional(),
  })
  .strict()
export type BatchExtractionEstimateRequest = z.output<typeof batchExtractionEstimateRequestSchema>

export const batchExtractionCalibrationSourceSchema = z.enum([
  'replay',
  'trial',
  'project',
  'global',
  'fallback',
])
export type BatchExtractionCalibrationSource = z.output<typeof batchExtractionCalibrationSourceSchema>

export const batchExtractionEstimateResponseSchema = z
  .object({
    available: z.boolean(),
    estimatedMs: z.number().finite().nonnegative().nullable(),
    estimatedQueueWaitMs: z.number().finite().nonnegative().nullable(),
    isReplay: z.boolean().optional(),
    perDocumentMs: z.record(z.string(), z.number().finite().nonnegative()).optional(),
    calibrationSource: batchExtractionCalibrationSourceSchema,
    sampleCount: z.number().int().nonnegative(),
    documentCount: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
  })
  .strict()
export type BatchExtractionEstimateResponse = z.output<typeof batchExtractionEstimateResponseSchema>

/**
 * A member is one durable Extraction: its head's lifecycle, whether its current result cut holds saved values, and a
 * finalization of that cut produced by the batch's own Schema Revision. Each member keeps its own cuts.
 */
const batchExtractionMemberSchema = z
  .object({
    extractionId: canonicalUuidSchema,
    sourceDocumentId: canonicalUuidSchema,
    sourceRepresentationRevisionId: canonicalUuidSchema,
    executionStatus: z.enum(['QUEUED', 'RUNNING', 'PAUSING', 'PAUSED', 'STOPPING', 'STOPPED', 'COMPLETED', 'FAILED']),
    completed: z.boolean(),
    /** The member adopted another selection after admission. Each value still has its own producer. */
    inputsRevised: z.boolean().optional(),
    /** The latest publication and its review status, independent of pilot eligibility. */
    resultSchemaRevisionId: canonicalUuidSchema.optional(),
    resultReviewed: z.boolean().optional(),
    reviewable: z.boolean(),
    /** How many values its current result cut found nothing for (`absent`): the review queue leads with the most. */
    missingCount: z.number().int().nonnegative(),
    currentReview: z.object({ snapshotVersion: z.number().int().positive(), feedbackVersion: z.number().int().nonnegative(),
      createdAt: z.iso.datetime(), schemaRevisionId: canonicalUuidSchema }).strict().nullable(),
    estimate: batchExtractionLiveEstimateSchema.optional(),
  })
  .strict()

/** A batch is QUEUED, RUNNING or COMPLETED from its members; it never fails as a whole, its members do. */
export const batchExtractionSchema = z
  .object({
    batchExtractionId: canonicalUuidSchema,
    projectContextId: canonicalUuidSchema,
    schemaRevisionId: canonicalUuidSchema,
    extractionSchemaId: canonicalUuidSchema,
    extractionSchemaName: z.string(),
    schemaRevisionNumber: z.number().int().positive(),
    strategy: extractionStrategySchema,
    executionStatus: projectOperationStatusSchema,
    createdAt: z.iso.datetime(),
    /** Opened before its Schema Revision was approved: a trial round. */
    trial: z.boolean(),
    members: z.array(batchExtractionMemberSchema),
    estimate: batchExtractionLiveEstimateSchema.optional(),
  })
  .strict()

export type BatchExtraction = z.output<typeof batchExtractionSchema>
export type BatchExtractionMember = BatchExtraction['members'][number]

export const batchExtractionOpenResponseSchema = z
  .object({
    batchExtraction: batchExtractionSchema,
    disposition: z.enum(['created', 'replayed']),
  })
  .strict()

export const batchExtractionResponseSchema = z
  .object({ batchExtraction: batchExtractionSchema })
  .strict()

/** A Source Document's latest Extraction as the project's summary counts it: its newest completed or reviewed one,
 *  in a Batch Extraction or of the document alone (`batchExtractionId` null). */
const latestExtractionSchema = z
  .object({
    sourceDocumentId: canonicalUuidSchema,
    extractionId: canonicalUuidSchema,
    schemaRevisionId: canonicalUuidSchema,
    sourceRepresentationRevisionId: canonicalUuidSchema,
    batchExtractionId: canonicalUuidSchema.nullable(),
    createdAt: z.iso.datetime(),
    completed: z.boolean(),
    /** Its latest finalized cut: the results and decisions reviewed. */
    review: z.object({ snapshotVersion: z.number().int().positive(), feedbackVersion: z.number().int().nonnegative() }).strict().nullable(),
  })
  .strict()

export type LatestExtraction = z.output<typeof latestExtractionSchema>

/** A completed run or a current finalization on this exact input pair.
 * Independent of batch pagination and the latest attempt's current inputs. */
const coveredSourceRevision = latestExtractionSchema.pick({
  sourceDocumentId: true, sourceRepresentationRevisionId: true, schemaRevisionId: true,
}).extend({
  /** The result is still available in History after this Extraction published on another revision. */
  earlierResult: z.object({
    extractionId: canonicalUuidSchema,
    snapshotVersion: z.number().int().positive(),
    reviewed: z.boolean(),
  }).strict().optional(),
})
export type CoveredSourceRevision = z.output<typeof coveredSourceRevision>

export const batchExtractionListResponseSchema = z
  // With latest=1: current results and named reviews per document and revision,
  // plus the newest attempt of any state for each document and template.
  .object({ batchExtractions: z.array(batchExtractionSchema), latestExtractions: z.array(latestExtractionSchema).optional(),
    reviewedExtractions: z.array(latestExtractionSchema).optional(), newestExtractionIds: z.array(canonicalUuidSchema).optional(),
    coveredSourceRevisions: z.array(coveredSourceRevision).optional() })
  .strict()
/** The same list asked for with `latest=1`. */
export const projectExtractionsResponseSchema = batchExtractionListResponseSchema.required({
  latestExtractions: true, reviewedExtractions: true, newestExtractionIds: true,
})

/** A member's run has settled for now: paused, stopped, failed or completed, so its saved values hold still. */
const SETTLED: ReadonlySet<BatchExtractionMember['executionStatus']> = new Set(['PAUSED', 'STOPPED', 'FAILED', 'COMPLETED'])

/** A round's members in review order: the most values found missing first, where a review likely finds most to do;
 *  equal counts keep their order. */
export const byMostMissing = (members: readonly BatchExtractionMember[]) =>
  members.toSorted((left, right) => right.missingCount - left.missingCount)

/** Whether a member's saved values can be reviewed: it holds some, and its run completed once or has settled. This is
 *  what the document's Results, the chat's review step and the batch's review grid all review; a member stopped or
 *  failed partway keeps what it saved. */
export const reviewableMember = (member: BatchExtractionMember) =>
  member.reviewable && (member.completed || SETTLED.has(member.executionStatus))

/** A newer extraction is available for comparison. Each batch member still owns its decisions. */
export const supersededMember = (member: BatchExtractionMember, newest: ReadonlySet<string> | null) =>
  newest !== null && !newest.has(member.extractionId)

/**
 * Execution counts and the separate persisted research-review digest.
 */
export function batchExtractionProgress(batch: BatchExtraction) {
  const extracted = batch.members.filter((member) => member.completed || member.currentReview !== null)
  // Reviewed, or reviewable now: a member stopped or failed partway with saved values is reviewed like any other.
  const toReview = batch.members.filter((member) => member.currentReview !== null || reviewableMember(member))
  // An empty result can have a named review, but cannot establish a reviewed pilot.
  // Keep it separate from the members with saved values to review.
  const reviewed = extracted.filter((member) => member.currentReview !== null)
  const unreviewable = extracted.filter((member) => !member.reviewable && member.currentReview === null)
  return {
    total: batch.members.length,
    extracted: extracted.length,
    succeeded: extracted.length,
    // The members a researcher can actually review: those reviewed, and those with saved values whose run completed or
    // settled (a member stopped or failed partway included). Completion is measured against these, never every member.
    reviewable: toReview.length,
    pending: batch.members.filter(
      (member) =>
        member.executionStatus === 'QUEUED' ||
        member.executionStatus === 'RUNNING',
    ).length,
    failed: batch.members.filter((member) => member.executionStatus === 'FAILED')
      .length,
    // A paused, failed or stopped member's finalized cut counts as reviewed too.
    reviewed: batch.members.filter((member) => member.currentReview !== null).length,
    unreviewable: unreviewable.length,
    needsReview: toReview.length - reviewed.length,
  }
}
