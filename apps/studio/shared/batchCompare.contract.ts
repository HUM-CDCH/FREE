import { z } from 'zod'
import { recordDescriptionSchema, recordScopeSchema, schemaNodesSchema } from 'extraction/schema'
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

export const schemaRelationSchema = z.enum(['same-definition', 'different-definition', 'unknown'])
export const aggregatedSchemaRelationSchema = z.enum([
  'same-definition',
  'different-definition',
  'unknown',
  'mixed',
])
export type AggregatedSchemaRelationDto = z.output<typeof aggregatedSchemaRelationSchema>

export const revisionPairDtoSchema = z
  .object({
    baselineRevisionId: z.string().nullable(),
    targetRevisionId: z.string().nullable(),
    baselineFieldIds: z.array(z.string()).optional(),
    targetFieldIds: z.array(z.string()).optional(),
    hasBaselineProducer: z.boolean().optional(),
    hasTargetProducer: z.boolean().optional(),
    bridgedMissingValue: z.boolean().optional(),
  })
  .strict()
export type RevisionPairDto = z.output<typeof revisionPairDtoSchema>

export const fallbackSchemaDefinitionDtoSchema = z
  .object({
    recordDescription: recordDescriptionSchema,
    recordScope: recordScopeSchema.nullable().optional(),
    schemaNodes: schemaNodesSchema,
  })
  .strict()
export type FallbackSchemaDefinitionDto = z.output<typeof fallbackSchemaDefinitionDtoSchema>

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
    key: z.string().min(1).optional(),
    fieldId: z.string().min(1),
    baselineFieldId: z.string().min(1).nullable().optional(),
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
    unreadableRecords: z.number().int().nonnegative().optional(),
    totalRecords: z.number().int().nonnegative(),
    compositeEntries: z.array(comparedCompositeEntrySchema).nullable(),
    baselineFieldIds: z.array(z.string()).optional(),
    targetFieldIds: z.array(z.string()).optional(),
    baselineFieldNames: z.array(z.string()).optional(),
    targetFieldNames: z.array(z.string()).optional(),
    baselineRevisionIds: z.array(z.string()).optional(),
    targetRevisionIds: z.array(z.string()).optional(),
    revisionPairs: z.array(revisionPairDtoSchema).optional(),
    templateRelation: aggregatedSchemaRelationSchema.nullable().optional(),
    fieldRelation: aggregatedSchemaRelationSchema.nullable().optional(),
    hasUnknownRelation: z.boolean().optional(),
    unresolvedMetadata: z.boolean().optional(),
    pairedRecords: z.number().int().nonnegative().optional(),
    unilateralRecords: z.number().int().nonnegative().optional(),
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
    baselineProducingRevisionIds: z.array(z.string()).optional(),
    targetProducingRevisionIds: z.array(z.string()).optional(),
    unresolvedRevisionIds: z.array(z.string()).optional(),
    definitionOnlyDiffCount: z.number().int().nonnegative().optional(),
    unknownRelationCount: z.number().int().nonnegative().optional(),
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
    definitionOnlyDocs: z.number().int().nonnegative().optional(),
    unknownRelationCells: z.number().int().nonnegative().optional(),
  })
  .strict()

export const batchCompareProjectionResponseSchema = z
  .object({
    baselineBatchId: canonicalUuidSchema,
    targetBatchId: canonicalUuidSchema,
    basis: comparisonBasisSchema,
    baselineSchema: schemaRevisionSchema.nullable(),
    targetSchema: schemaRevisionSchema.nullable(),
    revisions: z.record(z.string(), schemaRevisionSchema).optional(),
    fallbackDefinitions: z.record(z.string(), fallbackSchemaDefinitionDtoSchema).optional(),
    observedCoexistenceGroups: z.array(z.array(z.string().min(1))).optional(),
    revisionPairs: z.array(revisionPairDtoSchema).optional(),
    producingRevisions: z
      .object({
        baseline: z.array(z.string()),
        target: z.array(z.string()),
      })
      .strict()
      .optional(),
    unresolvedRevisionIds: z.array(z.string()).optional(),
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
