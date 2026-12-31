import type {
  ExtractionAttemptSnapshot,
  ExtractionModule,
} from 'extraction'
import type {
  DocumentReopenSnapshot,
  ResearcherProjectStore,
} from '../../../packages/db/src/project-store.js'
import {
  canonicalUuidSchema,
  documentReopenResponseSchema,
} from '../shared/projectContext.contract.js'
import { savedSchemaDefinitionSchema } from 'extraction/schema'
import { sourceCoverageSchema, type SourceCoverage } from '../shared/schemaSuggestionSource.contract.js'
import { z } from 'zod'
import {
  createResearcherExtractions,
  extractionAttemptDto,
} from './_extractions.js'
import {
  ApiError,
  json,
  noStore,
  noStoreError,
  persistenceUnavailable,
} from './_http.js'

const ROUTE =
  /^\/api\/project-contexts\/([^/]+)\/source-documents\/([^/]+)\/reopen$/

/** Durable state that cannot be projected is unreadable, not silently rewritten. */
function durable<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw persistenceUnavailable(
      parsed.error,
      'Stored research state could not be read.',
    )
  return parsed.data
}

/** The stored tree with its revision's record scope beside it; a tree that is not a definition is refused. */
function storedDefinition(schemaTree: unknown, recordScope: unknown) {
  return durable(savedSchemaDefinitionSchema, { ...(schemaTree as object), recordScope })
}

/** A saved source declaration is parsed strictly; absent coverage remains absent. */
function storedSourceCoverage(value: unknown): SourceCoverage | null {
  return value === null ? null : durable(sourceCoverageSchema, value)
}

function representationResources(
  projectContextId: string,
  sourceRepresentationId: string,
  version: string,
) {
  const resource = (artifact: string) =>
    `/api/project-contexts/${projectContextId}/source-representations/${sourceRepresentationId}/${artifact}?v=${version}`
  return {
    sourcePdfUrl: resource('pdf'),
    markdownUrl: resource('markdown'),
    parsedDocumentUrl: resource('source'),
  }
}

function extractionDto(
  extraction: ExtractionAttemptSnapshot | null,
  projectContextId: string,
  resourceVersion: string,
  schema: DocumentReopenSnapshot['extractionSchema'],
) {
  if (!extraction) return null
  if (
    !schema ||
    schema.schemaRevisionId !== extraction.schemaRevisionId ||
    schema.extractionSchemaId !== extraction.extractionSchemaId
  )
    throw persistenceUnavailable(
      new Error('The stored Extraction Schema Revision could not be read.'),
      'Stored research state could not be read.',
    )
  const definition = storedDefinition(schema.schemaTree, schema.recordScope)
  return {
    ...extractionAttemptDto(extraction),
    sourceRepresentation: {
      revisionNumber: extraction.sourceRepresentationRevisionNumber,
      resources: representationResources(
        projectContextId,
        extraction.sourceRepresentationRevisionId,
        resourceVersion,
      ),
    },
    extractionSchema: {
      extractionSchemaId: extraction.extractionSchemaId,
      revisionNumber: extraction.schemaRevisionNumber,
      ...definition,
    },
  }
}

async function reopenResponse(
  snapshot: DocumentReopenSnapshot,
  documentExtractions: {
    latestAttempt: ExtractionAttemptSnapshot | null
    latestReviewed: ExtractionAttemptSnapshot | null
    newestAttempt: ExtractionAttemptSnapshot | null
    newestTemplateExtractionId?: string
  },
  schemaFor: (
    extraction: ExtractionAttemptSnapshot | null,
  ) => Promise<DocumentReopenSnapshot['extractionSchema']>,
  currentSourceRepresentationId: string,
) {
  const { sourceRepresentation: representation } = snapshot
  // A local reset can recreate a seeded representation ID with new artifacts.
  const resourceVersion = encodeURIComponent(
    representation.createdAt.toISOString(),
  )
  const currentSchema = snapshot.extractionSchema
    ? storedDefinition(snapshot.extractionSchema.schemaTree, snapshot.extractionSchema.recordScope)
    : null
  const [attemptSchema, reviewedSchema, newestSchema] = await Promise.all([
    schemaFor(documentExtractions.latestAttempt),
    schemaFor(documentExtractions.latestReviewed),
    schemaFor(documentExtractions.newestAttempt),
  ])
  return documentReopenResponseSchema.parse({
    projectContext: {
      ...snapshot.projectContext,
      createdAt: snapshot.projectContext.createdAt.toISOString(),
    },
    sourceDocument: {
      ...snapshot.sourceDocument,
      createdAt: snapshot.sourceDocument.createdAt.toISOString(),
    },
    sourceRepresentation: {
      sourceRepresentationId: representation.sourceRepresentationId,
      revisionNumber: representation.revisionNumber,
      current:
        representation.sourceRepresentationId === currentSourceRepresentationId,
      resources: representationResources(
        snapshot.projectContext.projectContextId,
        representation.sourceRepresentationId,
        resourceVersion,
      ),
    },
    extractionSchema: snapshot.extractionSchema && {
      extractionSchemaId: snapshot.extractionSchema.extractionSchemaId,
      name: snapshot.extractionSchema.name,
      schemaRevisionId: snapshot.extractionSchema.schemaRevisionId,
      revisionNumber: snapshot.extractionSchema.revisionNumber,
      ...currentSchema!,
      sourceCoverage: storedSourceCoverage(snapshot.extractionSchema.sourceCoverage),
    },
    latestAttempt: extractionDto(
      documentExtractions.latestAttempt,
      snapshot.projectContext.projectContextId,
      resourceVersion,
      attemptSchema,
    ),
    latestReviewed: extractionDto(
      documentExtractions.latestReviewed,
      snapshot.projectContext.projectContextId,
      resourceVersion,
      reviewedSchema,
    ),
    ...(documentExtractions.newestTemplateExtractionId && {
      newestTemplateExtractionId: documentExtractions.newestTemplateExtractionId,
    }),
    newestAttempt: extractionDto(
      documentExtractions.newestAttempt,
      snapshot.projectContext.projectContextId,
      resourceVersion,
      newestSchema,
    ),
  })
}

export function createGetDocumentReopen(
  store: Pick<ResearcherProjectStore, 'getDocumentReopenSnapshot'>,
  module: Pick<ExtractionModule, 'readDocumentExtractions'>,
) {
  return async function getDocumentReopen(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url)
      const match = ROUTE.exec(url.pathname)
      if (!match)
        throw new ApiError(404, 'not_found', 'API route not found.')
      const [, projectContextId, sourceDocumentId] = match
      const extractionId = url.searchParams.get('extractionId')
      const preferred = url.searchParams.get('extractionSchemaId')
      const snapshotVersion = url.searchParams.get('snapshotVersion')
      if (snapshotVersion !== null && (!extractionId || !/^[1-9]\d*$/.test(snapshotVersion) || !Number.isSafeInteger(Number(snapshotVersion))))
        throw new ApiError(422, 'invalid_request', 'A snapshot version must be a positive integer for a named Extraction.')
      if (
        !canonicalUuidSchema.safeParse(projectContextId).success ||
        !canonicalUuidSchema.safeParse(sourceDocumentId).success ||
        (preferred !== null && !canonicalUuidSchema.safeParse(preferred).success) ||
        (extractionId !== null &&
          !canonicalUuidSchema.safeParse(extractionId).success)
      )
        throw new ApiError(
          422,
          'invalid_request',
          'Identities must be canonical lowercase UUIDs.',
        )

      const readExtractions = (extractionSchemaId?: string) =>
        module
          .readDocumentExtractions({
            sourceDocumentId,
            ...(extractionId ? { extractionId } : extractionSchemaId ? { extractionSchemaId } : {}),
            ...(snapshotVersion !== null ? { snapshotVersion: Number(snapshotVersion) } : {}),
          })
          .catch((cause) => {
            throw persistenceUnavailable(cause)
          })
      const readUnrouted = (extractionSchemaId: string) =>
        module.readDocumentExtractions({ sourceDocumentId, extractionSchemaId }).catch((cause) => {
          throw persistenceUnavailable(cause)
        })
      const readSnapshot = (
        pins?: Parameters<
          ResearcherProjectStore['getDocumentReopenSnapshot']
        >[2],
        template = preferred,
      ) =>
        store
          .getDocumentReopenSnapshot(
            projectContextId,
            sourceDocumentId,
            pins,
            ...(template && !pins ? [template] : []),
          )
          .catch((cause) => {
            throw persistenceUnavailable(cause)
          })

      const currentSnapshot = await readSnapshot()
      if (!currentSnapshot)
        throw new ApiError(
          404,
          'not_found',
          'That Source Document has no durable snapshot in this Project Context.',
        )
      const templateId = currentSnapshot.extractionSchema?.extractionSchemaId
      const selected = await readExtractions(templateId)
      if (extractionId && !selected?.latestAttempt)
        throw new ApiError(
          404,
          'not_found',
          'That Source Document has no durable snapshot in this Project Context.',
        )
      const selectedAttempt = selected?.latestAttempt ?? null
      const snapshot = selectedAttempt
        ? await readSnapshot({
            sourceRepresentationRevisionId:
              selectedAttempt.sourceRepresentationRevisionId,
            schemaRevisionId: selectedAttempt.schemaRevisionId,
          })
        : currentSnapshot
      if (!snapshot)
        throw new ApiError(
          404,
          'not_found',
          'That Source Document has no durable snapshot in this Project Context.',
        )
      const documentExtractions =
        selected ??
        (await readExtractions(templateId)) ?? {
          sourceRepresentationRevisionId:
            snapshot.sourceRepresentation.sourceRepresentationId,
          latestAttempt: null,
          latestReviewed: null,
        }
      if (
        documentExtractions.sourceRepresentationRevisionId !==
        snapshot.sourceRepresentation.sourceRepresentationId
      )
        throw persistenceUnavailable(
          new Error('The reopened Extraction pins changed during the read.'),
          'Stored research state could not be read.',
        )

      const schemas = new Map<
        string,
        Promise<DocumentReopenSnapshot['extractionSchema']>
      >()
      const schemaFor = (
        extraction: ExtractionAttemptSnapshot | null,
      ) => {
        if (!extraction) return Promise.resolve(null)
        if (
          snapshot.sourceRepresentation.sourceRepresentationId ===
            extraction.sourceRepresentationRevisionId &&
          snapshot.extractionSchema?.schemaRevisionId ===
            extraction.schemaRevisionId
        )
          return Promise.resolve(snapshot.extractionSchema)
        const existing = schemas.get(extraction.schemaRevisionId)
        if (existing) return existing
        const pending = readSnapshot({
          sourceRepresentationRevisionId:
            extraction.sourceRepresentationRevisionId,
          schemaRevisionId: extraction.schemaRevisionId,
        }).then((pinned) => pinned?.extractionSchema ?? null)
        schemas.set(extraction.schemaRevisionId, pending)
        return pending
      }

      // Opening History explicitly selects the run's template. The editor uses its current
      // revision, the result stays on its pinned reading, and the single-run guard spans templates.
      const routedTemplate = extractionId && selectedAttempt ? selectedAttempt.extractionSchemaId : null
      const current = routedTemplate && templateId !== routedTemplate
        ? await readSnapshot(undefined, routedTemplate)
        : currentSnapshot
      if (!current || (routedTemplate && current.extractionSchema?.extractionSchemaId !== routedTemplate))
        throw new ApiError(404, 'not_found', 'The template of this Extraction is no longer available.')
      const normal = routedTemplate ? await readUnrouted(routedTemplate) : documentExtractions
      const newestAttempt = normal?.newestAttempt ?? normal?.latestAttempt ?? null
      return json(
        await reopenResponse(
          { ...snapshot, extractionSchema: current.extractionSchema },
          { ...documentExtractions, latestReviewed: normal?.latestReviewed ?? null, newestAttempt,
            newestTemplateExtractionId: routedTemplate && normal?.latestAttempt?.extractionSchemaId === routedTemplate
              && normal.latestAttempt.extractionId !== selectedAttempt?.extractionId ? normal.latestAttempt.extractionId : undefined },
          schemaFor,
          // The unpinned read names the document's current revision.
          current.sourceRepresentation.sourceRepresentationId,
        ),
        { headers: noStore },
      )
    } catch (error) {
      return noStoreError(error)
    }
  }
}

export function createResearcherApiHandlers(
  store: ResearcherProjectStore,
): Readonly<
  Record<string, (request: Request) => Response | Promise<Response>>
> {
  return {
    GET: createGetDocumentReopen(
      store,
      createResearcherExtractions(store.researcherAccountId),
    ),
  }
}
