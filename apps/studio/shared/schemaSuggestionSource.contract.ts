import { CANONICAL_UUID } from 'studio-configuration'
import { z } from 'zod'

// Defined here rather than imported: projectContext.contract imports this module for a reopened revision's declaration.
const sourceDocumentIdSchema = z.string().regex(CANONICAL_UUID, 'Must be a canonical lowercase UUID.')

/** A range of a Source Document's canonical Markdown that Schema Suggestion did not send to the model: character
 *  offsets `[start, end)` (UTF-16 indices) into the whole source, and the physical page it lies on (null when the source's
 *  page boundaries were unavailable). */
export const sourceOmissionSchema = z
  .object({
    page: z.number().int().positive().nullable(),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  })
  .strict()
  .refine((omission) => omission.start < omission.end)

/**
 * What one Schema Suggestion's model call received of its Source Document: all of it, or everything except the
 * declared ranges. A suggestion made from excerpts says so; it never claims whole-source coverage.
 */
export function coverageSchema(limits?: { omissions: number; revisionId: number }) {
  const omissions = z.array(sourceOmissionSchema).min(1)
  return z.discriminatedUnion('complete', [
    z.object({ complete: z.literal(true) }).strict(),
    z
      .object({
        complete: z.literal(false),
        sourceCharacters: z.number().int().positive(),
        omitted: limits ? omissions.max(limits.omissions) : omissions,
        /** The Source Representation revision it describes; absent from a declaration recorded before it was kept. */
        sourceRepresentationRevisionId: (limits ? z.string().trim().min(1).max(limits.revisionId) : z.string()).optional(),
      })
      .strict(),
  ])
}

export const sourceCoverageSchema = coverageSchema()

export type SourceOmission = z.infer<typeof sourceOmissionSchema>
export type SourceCoverage = z.infer<typeof sourceCoverageSchema>

/**
 * A Batch Schema Suggestion's declaration, one entry per Source Document: what its suggestion read of the source (null
 * when not recorded), and whether the common-schema merge read that suggestion (`combined`; false when the combined
 * suggestions exceeded the merge's input limit and this one was left out whole).
 */
export const batchSourceCoverageSchema = z
  .array(
    z
      .object({ sourceDocumentId: sourceDocumentIdSchema, sourceCoverage: sourceCoverageSchema.nullable(), combined: z.boolean() })
      .strict(),
  )
  .min(1)

export type BatchSourceCoverage = z.infer<typeof batchSourceCoverageSchema>
