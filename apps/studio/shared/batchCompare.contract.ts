import { z } from 'zod'
import { canonicalUuidSchema } from './projectContext.contract.js'
import { schemaRevisionSchema } from './schemaRevision.contract.js'

export const comparisonBasisSchema = z.enum(['model', 'reviewed'])
export type ComparisonBasisDto = z.output<typeof comparisonBasisSchema>

export const valueDiffStatusSchema = z.enum([
  'unchanged',
  'changed',
  'added',
  'removed',
  'newly-found',
  'lost',
  'unreadable',
])

export const textDiffSegmentSchema = z
  .object({
    kind: z.enum(['same', 'removed', 'added']),
    text: z.string(),
  })
  .strict()

export const comparedCompositeEntrySchema = z
  .object({
    key: z.string(),
    label: z.string(),
    status: z.enum(['unchanged', 'changed', 'added', 'removed']),
    baselineText: z.string().nullable(),
    targetText: z.string().nullable(),
    inlineSegments: z.array(textDiffSegmentSchema).nullable(),
  })
  .strict()

export const batchCompareColumnDtoSchema = z
  .object({
    fieldId: z.string().min(1),
    name: z.string().min(1),
    displayName: z.string(),
    document: z.boolean(),
    schemaChangeKind: z.enum(['added', 'removed', 'modified']).nullable(),
  })
  .strict()
export type BatchCompareColumnDto = z.output<typeof batchCompareColumnDtoSchema>

export const batchCompareCellDtoSchema = z
  .object({
    fieldId: z.string().min(1),
    status: valueDiffStatusSchema,
    baselineSummary: z.string(),
    targetSummary: z.string(),
    changedRecords: z.number().int().nonnegative(),
    totalRecords: z.number().int().nonnegative(),
    compositeEntries: z.array(comparedCompositeEntrySchema).nullable(),
  })
  .strict()
export type BatchCompareCellDto = z.output<typeof batchCompareCellDtoSchema>

export const batchCompareRowDtoSchema = z
  .object({
    sourceDocumentId: canonicalUuidSchema,
    name: z.string(),
    alignment: z.enum(['shared', 'unavailable', 'only-in-baseline', 'only-in-target']),
    unavailableReason: z.string().optional(),
    baselineExtractionId: canonicalUuidSchema.nullable(),
    targetExtractionId: canonicalUuidSchema.nullable(),
    baselineSnapshotVersion: z.number().int().nonnegative().nullable(),
    baselineFeedbackVersion: z.number().int().nonnegative().nullable(),
    targetSnapshotVersion: z.number().int().nonnegative().nullable(),
    targetFeedbackVersion: z.number().int().nonnegative().nullable(),
    cells: z.record(z.string(), batchCompareCellDtoSchema),
    changedCount: z.number().int().nonnegative(),
    missingBaseline: z.number().int().nonnegative(),
    missingTarget: z.number().int().nonnegative(),
    recordsBaseline: z.number().int().nonnegative(),
    recordsTarget: z.number().int().nonnegative(),
  })
  .strict()
export type BatchCompareRowDto = z.output<typeof batchCompareRowDtoSchema>

export const batchCompareStatsSchema = z
  .object({
    sharedDocs: z.number().int().nonnegative(),
    unavailableDocs: z.number().int().nonnegative(),
    onlyBaselineDocs: z.number().int().nonnegative(),
    onlyTargetDocs: z.number().int().nonnegative(),
    changedDocs: z.number().int().nonnegative(),
    changedValues: z.number().int().nonnegative(),
    missingBaseline: z.number().int().nonnegative(),
    missingTarget: z.number().int().nonnegative(),
    recordsBaseline: z.number().int().nonnegative(),
    recordsTarget: z.number().int().nonnegative(),
  })
  .strict()

export const batchCompareProjectionResponseSchema = z
  .object({
    baselineBatchId: canonicalUuidSchema,
    targetBatchId: canonicalUuidSchema,
    basis: comparisonBasisSchema,
    baselineSchema: schemaRevisionSchema.nullable(),
    targetSchema: schemaRevisionSchema.nullable(),
    columns: z.array(batchCompareColumnDtoSchema),
    rows: z.array(batchCompareRowDtoSchema),
    stats: batchCompareStatsSchema,
    generatedAt: z.iso.datetime(),
  })
  .strict()
export type BatchCompareProjectionResponse = z.output<typeof batchCompareProjectionResponseSchema>

// Both projections use one read of the saved result and feedback versions.
export const batchCompareProjectionsResponseSchema = z
  .object({
    model: batchCompareProjectionResponseSchema,
    reviewed: batchCompareProjectionResponseSchema,
  })
  .strict()
export type BatchCompareProjectionsResponse = z.output<typeof batchCompareProjectionsResponseSchema>
