import { CANONICAL_UUID } from 'studio-configuration'
import { z } from 'zod'
import { extractionAttemptSchema } from './extraction.contract'
import { documentSearchPageSize, projectContextNameSchema } from './projectNames.js'
import { sourceCoverageSchema } from './schemaSuggestionSource.contract'
import {
  recordDescriptionSchema,
  recordScopeSchema,
  schemaNodesSchema,
} from 'extraction/schema'

export { documentSearchPageSize, projectContextNameLimit, projectContextNameSchema } from './projectNames.js'

// Older Studio tabs validate the project list strictly and cannot accept a batch id.
export const RUNNING_BATCH_ID_HEADER = 'X-FREE-Running-Batch-Id'

export const canonicalUuidSchema = z
  .string()
  .regex(CANONICAL_UUID, 'Must be a canonical lowercase UUID.')

export const documentSearchResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  documents: z.array(z.object({
    projectContextId: canonicalUuidSchema,
    projectName: z.string(),
    sourceDocumentId: canonicalUuidSchema,
    name: z.string(),
  })).max(documentSearchPageSize),
})

const timestamp = z.iso
  .datetime({ offset: true })
  .refine((value) => value.endsWith('Z'))
export const projectContextSummarySchema = z
  .object({
    projectContextId: canonicalUuidSchema,
    name: z.string(),
    createdAt: timestamp,
  })
  .strict()
/** The furthest step a Project Context has reached in the guided workflow. It never moves back. */
export const projectContextWorkflowPhaseSchema = z.enum([
  'upload',
  'schema',
  'pilot',
  'approve',
  'batch',
  'review',
])
const nonNegativeCount = z.number().int().nonnegative()
/**
 * Persisted per-project state computed server-side behind the store boundary,
 * so home cards never fan out per-project reads. The stale flag is
 * `staleSourceDocumentCount > 0`: a Source Document counts as stale exactly
 * when its Current Source Representation Revision differs from the one pinned
 * by its latest Extraction.
 */
export const projectContextActivitySummarySchema = z
  .object({
    phase: projectContextWorkflowPhaseSchema,
    extractionCount: nonNegativeCount,
    extractedSourceDocumentCount: nonNegativeCount,
    reviewedSourceDocumentCount: nonNegativeCount,
    /** Documents with a finalized cut on this revision, even if a newer result needs review. */
    exportableSourceDocumentCount: nonNegativeCount.optional(),
    /** Whether any revision of this same template has already been approved. */
    hasStabilisedSibling: z.boolean().optional(),
    staleSourceDocumentCount: nonNegativeCount,
    /** Source Documents whose latest Extraction is missing, on another revision than the current one, or stale. */
    pendingExtractionSourceDocumentCount: nonNegativeCount,
    currentSchemaRevisionId: canonicalUuidSchema.nullable(),
    /** The Current Schema Revision is approved for Batch Extraction. */
    schemaStabilised: z.boolean(),
    /** The revision qualifies for approval through a reviewed pilot or earlier approval. */
    currentSchemaRevisionReviewed: z.boolean(),
    lastActivityAt: timestamp,
    runningBatch: z
      .object({
        batchExtractionId: canonicalUuidSchema.optional(),
        completedMemberCount: nonNegativeCount,
        memberCount: nonNegativeCount,
        estimatedCompletionAt: timestamp.nullable().optional(),
        estimateBasis: z.enum(['progress', 'calibration', 'fallback', 'paused']).optional(),
      })
      .strict()
      .nullable(),
  })
  .strict()
export const projectContextListItemSchema = projectContextSummarySchema
  .extend({
    sourceDocumentCount: z.number().int().nonnegative(),
    summary: projectContextActivitySummarySchema,
    templateSummaries: z.array(z.strictObject({
      extractionSchemaId: canonicalUuidSchema,
      name: z.string(),
      revisionNumber: z.number().int().positive(),
      summary: projectContextActivitySummarySchema,
    })).optional(),
  })
  .strict()
export const sourceDocumentSummarySchema = z
  .object({
    sourceDocumentId: canonicalUuidSchema,
    name: z.string(),
    createdAt: timestamp,
  })
  .strict()
const projectContextSourceDocumentSchema = sourceDocumentSummarySchema
  .extend({
    pageCount: z.number().int().positive().nullable(),
    sourceRepresentationRevisionId: canonicalUuidSchema.optional(),
  })
  .strict()
export const projectContextWriteRequestSchema = z
  .object({ name: projectContextNameSchema })
  .strict()
export const projectContextResponseSchema = z
  .object({ projectContext: projectContextSummarySchema })
  .strict()
/**
 * One persisted event across the researcher's Project Contexts: an Extraction
 * appended, Review Decisions stored, a Schema Revision appended, or a Batch
 * Extraction opened.
 */
export const projectContextActivityEventSchema = z
  .object({
    kind: z.enum([
      'extraction_appended',
      'review_decisions_stored',
      'schema_revision_appended',
      'batch_extraction_opened',
    ]),
    projectContextId: canonicalUuidSchema,
    projectContextName: z.string(),
    occurredAt: timestamp,
  })
  .strict()
export const projectContextListResponseSchema = z
  .object({
    projectContexts: z.array(projectContextListItemSchema),
    recentActivity: z.array(projectContextActivityEventSchema),
  })
  .strict()
export const projectContextWithDocumentsResponseSchema = z
  .object({
    projectContext: projectContextSummarySchema,
    sourceDocuments: z.array(projectContextSourceDocumentSchema),
  })
  .strict()
export const projectContextErrorSchema = z
  .object({
    code: z.enum([
      'invalid_request',
      'not_found',
      'persistence_unavailable',
      'source_artifact_unavailable',
      'source_ingestion_failed',
      'source_ingestion_timeout',
      // Retry of a failed Source Ingestion: the PDF is gone, the attempt is not a failure, or it is still stopping.
      'source_not_retained',
      'ingestion_not_retryable',
      'ingestion_stopping',
    ]),
    message: z.string(),
  })
  .strict()
export const projectContextErrorResponseSchema = z
  .object({ error: projectContextErrorSchema })
  .strict()

const revisionNumber = z.number().int().positive()

/** Same-origin resources pinned to the exact reopened representation. */
export const sourceRepresentationResourcesSchema = z
  .object({
    sourcePdfUrl: z.string(),
    markdownUrl: z.string(),
    parsedDocumentUrl: z.string(),
  })
  .strict()

export const reopenedExtractionSchema = extractionAttemptSchema
  .extend({
    sourceRepresentation: z
      .object({
        revisionNumber,
        resources: sourceRepresentationResourcesSchema,
      })
      .strict(),
    extractionSchema: z
      .object({
        extractionSchemaId: canonicalUuidSchema,
        revisionNumber,
        recordDescription: recordDescriptionSchema,
        /** The pinned revision's record scope; null for a legacy revision that declares none. */
        recordScope: recordScopeSchema.nullable(),
        schemaNodes: schemaNodesSchema,
      })
      .strict(),
  })
  .strict()

export const documentReopenResponseSchema = z
  .object({
    projectContext: projectContextSummarySchema,
    sourceDocument: sourceDocumentSummarySchema,
    sourceRepresentation: z
      .object({
        sourceRepresentationId: canonicalUuidSchema,
        revisionNumber,
        /**
         * Whether this is the Source Document's current Source Representation
         * Revision. A reopen by `extractionId` opens that Extraction's own
         * revision, which reprocessing may have superseded.
         */
        current: z.boolean(),
        resources: sourceRepresentationResourcesSchema,
      })
      .strict(),
    extractionSchema: z
      .object({
        extractionSchemaId: canonicalUuidSchema,
        name: z.string().min(1),
        schemaRevisionId: canonicalUuidSchema,
        revisionNumber,
        recordDescription: recordDescriptionSchema,
        /** The current revision's record scope; null for a legacy revision that declares none. */
        recordScope: recordScopeSchema.nullable(),
        schemaNodes: schemaNodesSchema,
        /** What the Schema Suggestion behind this revision read of its source; null when not recorded. */
        sourceCoverage: sourceCoverageSchema.nullable(),
      })
      .strict()
      .nullable(),
    latestAttempt: reopenedExtractionSchema.nullable(),
    latestReviewed: reopenedExtractionSchema.nullable(),
    /** Newest attempt across templates on the current Source Representation. Guards single-run admission. */
    newestAttempt: reopenedExtractionSchema.nullable(),
    /** When History pins an older run, "Open latest" follows that run's template. */
    newestTemplateExtractionId: canonicalUuidSchema.optional(),
  })
  .strict()
