import {
  db,
  readBatchEstimateTargets,
  type BatchEstimateTargets,
  type ModelConfigurationStore,
  type ResearcherProjectStore,
} from 'db'
import {
  ExtractionError,
  type BatchExtractionSnapshot,
  type ScheduleBatchResult,
} from 'extraction'
import { createDurableRepository, type DurablePage } from 'extraction/durable'
import {
  batchCompareProjectionsResponseSchema,
  type ComparisonBasisDto,
} from '../shared/batchCompare.contract.js'
import { canCompareBatchMember, diffBatchExtractions } from '../shared/batchComparison.js'
import {
  batchExtractionEstimateRequestSchema,
  batchExtractionEstimateResponseSchema,
  batchExtractionListResponseSchema,
  batchExtractionOpenResponseSchema,
  batchExtractionRequestSchema,
  batchExtractionResponseSchema,
  type BatchExtractionLiveEstimate,
} from '../shared/batchExtraction.contract.js'
import { canonicalUuidSchema } from '../shared/projectContext.contract.js'
import { schemaRevisionSchema } from '../shared/schemaRevision.contract.js'
import {
  ApiError,
  boundedLimit,
  boundedValidationDetails,
  json,
  noStore,
  noStoreError,
  parseJsonRequest,
  persistenceUnavailable,
} from './_http.js'
import { createResearcherExtractions } from './_extractions.js'
import {
  extractionQueueEstimator,
  resolveBatchEstimateInput,
  type ExtractionQueueEstimator,
} from './_extraction_queue.js'
import { methodRefusal } from './_method_refusals.js'
import { revisionDto } from './schema_revisions.js'

const COLLECTION_ROUTE = '/api/batch-extractions'
const ESTIMATE_ROUTE = '/api/batch-extractions/estimate'
const COMPARE_ROUTE = '/api/batch-extractions/compare'
const ITEM_ROUTE = /^\/api\/batch-extractions\/([0-9a-f-]+)$/

export type BatchExtractionsDependencies = Readonly<{
  estimator?: Pick<
    ExtractionQueueEstimator,
    'estimatePreStart' | 'estimateLiveBatches' | 'countDocumentPages'
  >
  configurations?: Pick<ModelConfigurationStore, 'read'>
  readTargets?: (
    researcherAccountId: string,
    projectContextId: string,
    schemaRevisionId: string,
    sourceDocumentIds: readonly string[],
  ) => Promise<BatchEstimateTargets | null>
  selectionExists?: (projectContextId: string, selectionId: string) => Promise<boolean>
  readComparePages?: (extractionIds: readonly string[]) => Promise<ReadonlyMap<string, DurablePage>>
}>

function batchDto(
  batch: BatchExtractionSnapshot,
  batchEstimates?: ReadonlyMap<string, BatchExtractionLiveEstimate>,
  memberEstimates?: ReadonlyMap<string, BatchExtractionLiveEstimate>,
) {
  const batchEstimate = batchEstimates?.get(batch.batchExtractionId)
  return {
    batchExtractionId: batch.batchExtractionId,
    projectContextId: batch.projectContextId,
    schemaRevisionId: batch.schemaRevisionId,
    extractionSchemaId: batch.extractionSchemaId,
    extractionSchemaName: batch.extractionSchemaName,
    schemaRevisionNumber: batch.schemaRevisionNumber,
    strategy: batch.strategy,
    executionStatus: batch.executionStatus,
    createdAt: batch.createdAt.toISOString(),
    trial: batch.trial,
    members: batch.members.map((member) => {
      const memberEstimate = memberEstimates?.get(member.extractionId)
      return {
        extractionId: member.extractionId,
        sourceDocumentId: member.sourceDocumentId,
        sourceRepresentationRevisionId: member.sourceRepresentationRevisionId,
        executionStatus: member.executionStatus,
        reviewable: member.reviewable,
        missingCount: member.missingCount,
        completed: member.completed,
        currentReview: member.currentReview && {
          ...member.currentReview,
          createdAt: member.currentReview.createdAt.toISOString(),
        },
        ...(memberEstimate ? { estimate: memberEstimate } : {}),
      }
    }),
    ...(batchEstimate ? { estimate: batchEstimate } : {}),
  }
}

function unavailableUnlessNotFound(error: unknown, message: string): never {
  if (error instanceof ExtractionError && error.code === 'not_found')
    throw new ApiError(404, 'not_found', message, { cause: error })
  throw persistenceUnavailable(error)
}

/** The HTTP boundary schedules durable work; it never waits for model execution. */
export function createResearcherApiHandlers(
  store: ResearcherProjectStore,
  dependencies: BatchExtractionsDependencies = {},
): Readonly<
  Record<string, (request: Request) => Response | Promise<Response>>
> {
  const extractionModule = createResearcherExtractions(
    store.researcherAccountId,
  )
  const estimator = dependencies.estimator ?? extractionQueueEstimator
  const readTargets =
    dependencies.readTargets ??
    ((
      researcherAccountId: string,
      projectContextId: string,
      schemaRevisionId: string,
      sourceDocumentIds: readonly string[],
    ) =>
      readBatchEstimateTargets(
        researcherAccountId,
        projectContextId,
        schemaRevisionId,
        sourceDocumentIds,
        db,
      ))
  const selectionExists = dependencies.selectionExists
  const readComparePages =
    dependencies.readComparePages ??
    ((extractionIds: readonly string[]) =>
      createDurableRepository(store.researcherAccountId).comparePages(extractionIds))

  const open = async (request: Request) => {
    const parsed = batchExtractionRequestSchema.safeParse(
      await parseJsonRequest(request),
    )
    if (!parsed.success)
      throw new ApiError(422, 'invalid_request', 'The Batch Extraction request is invalid.', {
        details: boundedValidationDetails('request', parsed.error.issues.map((issue) => ({
          path: issue.path.map(String).join('.'),
          message: issue.message,
        }))),
      })
    const { force, method, ...selection } = parsed.data
    // Admission compares the submitted method with the account's saved one; this handler never reads the account.
    let opened: ScheduleBatchResult
    try {
      opened = await extractionModule.scheduleBatch({
        ...selection,
        method,
        repetition: force ? 'create-new' : 'reuse-equal-selection',
      })
    } catch (error) {
      const refused = methodRefusal(error)
      if (refused) throw refused
      // A submitted method that does not fit the strategy.
      if (error instanceof ExtractionError && error.code === 'invalid_request')
        throw new ApiError(422, 'invalid_request', error.message, { cause: error })
      if (
        error instanceof ExtractionError &&
        (error.code === 'invalid_extraction_pins' ||
          error.code === 'batch_conflict')
      )
        throw new ApiError(
          422,
          'invalid_batch_selection',
          'Use the Current Schema Revision and Source Documents in this Project Context with a Source Representation.',
          { cause: error },
        )
      if (error instanceof ExtractionError && error.code === 'schema_not_stabilised')
        throw new ApiError(
          409,
          'schema_not_stabilised',
          'Stabilise this Schema Revision before running a Batch Extraction against it.',
          { cause: error },
        )
      unavailableUnlessNotFound(error, 'Project Context was not found.')
    }
    return json(
      batchExtractionOpenResponseSchema.parse({
        batchExtraction: batchDto(opened.batch),
        disposition: opened.disposition,
      }),
      { status: 202, headers: noStore },
    )
  }

  const estimate = async (request: Request) => {
    const parsed = batchExtractionEstimateRequestSchema.safeParse(
      await parseJsonRequest(request),
    )
    if (!parsed.success)
      throw new ApiError(422, 'invalid_request', 'The Batch Extraction estimate request is invalid.', {
        details: boundedValidationDetails(
          'request',
          parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join('.'),
            message: issue.message,
          })),
        ),
      })
    const { projectContextId, schemaRevisionId, sourceDocumentIds, force } = parsed.data
    const targets = await readTargets(
      store.researcherAccountId,
      projectContextId,
      schemaRevisionId,
      sourceDocumentIds,
    ).catch((cause) => {
      throw persistenceUnavailable(cause)
    })
    if (!targets) throw new ApiError(404, 'not_found', 'Project Context was not found.')
    if (targets.status !== 'ok') {
      throw new ApiError(
        404,
        'not_found',
        targets.status === 'missing_schema' ? 'Schema Revision was not found.' : 'Source Document was not found.',
      )
    }

    const strategy =
      parsed.data.strategy ??
      (targets.schemaRevision.recordScope === 'document'
        ? 'ARTICLE'
        : targets.schemaRevision.recordScope === 'records'
          ? 'CATALOG'
          : null)

    if (strategy === null) {
      const totalPages = await estimator
        .countDocumentPages(targets.documents.map((doc) => doc.artifactReference))
        .catch(() => 0)
      return json(
        batchExtractionEstimateResponseSchema.parse({
          available: false,
          estimatedMs: null,
          estimatedQueueWaitMs: null,
          calibrationSource: 'fallback',
          sampleCount: 0,
          documentCount: targets.documents.length,
          totalPages,
        }),
        { headers: noStore },
      )
    }

    let resolved: Awaited<ReturnType<typeof resolveBatchEstimateInput>>
    try {
      resolved = await resolveBatchEstimateInput({
        researcherAccountId: store.researcherAccountId,
        projectContextId,
        schemaRevisionId,
        strategy,
        sourceDocumentIds,
        force,
        configurations: dependencies.configurations,
        selectionExists,
      })
    } catch (error) {
      const refused = methodRefusal(error)
      if (refused) throw refused
      throw error
    }

    if (resolved.replay) {
      const totalPages = await estimator
        .countDocumentPages(targets.documents.map((doc) => doc.artifactReference))
        .catch(() => 0)
      return json(
        batchExtractionEstimateResponseSchema.parse({
          available: true,
          estimatedMs: 0,
          estimatedQueueWaitMs: 0,
          isReplay: true,
          calibrationSource: 'replay',
          sampleCount: 0,
          documentCount: targets.documents.length,
          totalPages,
        }),
        { headers: noStore },
      )
    }

    const result = await estimator
      .estimatePreStart({
        projectContextId,
        schemaRevisionId,
        strategy,
        schemaBytes: targets.schemaRevision.schemaBytes ?? null,
        requestedModels: resolved.requestedModels,
        modelProfile: resolved.modelProfile,
        schemaStabilised: targets.schemaRevision.stabilised,
        documents: targets.documents,
      })
      .catch(async () => {
        const totalPages = await estimator
          .countDocumentPages(targets.documents.map((doc) => doc.artifactReference))
          .catch(() => 0)
        return {
          available: false,
          estimatedMs: null,
          estimatedQueueWaitMs: null,
          calibrationSource: 'fallback' as const,
          sampleCount: 0,
          documentCount: targets.documents.length,
          totalPages,
        }
      })

    return json(batchExtractionEstimateResponseSchema.parse(result), {
      headers: noStore,
    })
  }

  const dated = <T extends { createdAt: Date }>(extraction: T) => ({ ...extraction, createdAt: extraction.createdAt.toISOString() })
  const list = async (url: URL) => {
    const projectContextId = url.searchParams.get('projectContextId')
    if (
      !projectContextId ||
      !canonicalUuidSchema.safeParse(projectContextId).success
    )
      throw new ApiError(
        422,
        'invalid_request',
        'projectContextId must be a canonical lowercase UUID.',
      )
    let batches: readonly BatchExtractionSnapshot[]
    try {
      batches = await extractionModule.listBatches({
        projectContextId,
        limit: boundedLimit(url),
      })
    } catch (error) {
      unavailableUnlessNotFound(error, 'Project Context was not found.')
    }
    const liveEstimates =
      batches.length > 0 ? await estimator.estimateLiveBatches(batches).catch(() => null) : null
    // Only a read that asks for it (`latest=1`) pays for each document's latest Extraction; the batch list stays cheap.
    const latest = url.searchParams.get('latest') === '1'
      ? await store.listLatestExtractions(projectContextId).catch((cause) => { throw persistenceUnavailable(cause) })
      : null
    return json(
      batchExtractionListResponseSchema.parse({
        batchExtractions: batches.map((batch) =>
          batchDto(batch, liveEstimates?.batchEstimates, liveEstimates?.memberEstimates),
        ),
        ...latest && { latestExtractions: latest.extractions.map(dated), reviewedExtractions: latest.reviewedExtractions.map(dated),
          newestExtractionIds: latest.newestExtractionIds },
      }),
      { headers: noStore },
    )
  }

  const read = async (url: URL, batchExtractionId: string) => {
    const projectContextId = url.searchParams.get('projectContextId')
    if (
      !projectContextId ||
      !canonicalUuidSchema.safeParse(projectContextId).success ||
      !canonicalUuidSchema.safeParse(batchExtractionId).success
    )
      throw new ApiError(
        422,
        'invalid_request',
        'The Batch Extraction identity is invalid.',
      )
    let batch: BatchExtractionSnapshot
    try {
      batch = await extractionModule.readBatch({
        projectContextId,
        batchExtractionId,
      })
    } catch (error) {
      unavailableUnlessNotFound(error, 'Batch Extraction was not found.')
    }
    const liveEstimates = await estimator.estimateLiveBatches([batch]).catch(() => null)
    return json(
      batchExtractionResponseSchema.parse({
        batchExtraction: batchDto(
          batch,
          liveEstimates?.batchEstimates,
          liveEstimates?.memberEstimates,
        ),
      }),
      { headers: noStore },
    )
  }

  const compare = async (url: URL) => {
    const projectContextId = url.searchParams.get('projectContextId')
    const baselineBatchId = url.searchParams.get('baselineBatchId')
    const targetBatchId = url.searchParams.get('targetBatchId')
    if (
      !projectContextId ||
      !baselineBatchId ||
      !targetBatchId ||
      !canonicalUuidSchema.safeParse(projectContextId).success ||
      !canonicalUuidSchema.safeParse(baselineBatchId).success ||
      !canonicalUuidSchema.safeParse(targetBatchId).success
    ) {
      throw new ApiError(
        422,
        'invalid_request',
        'The Batch Compare query parameters are invalid.',
      )
    }

    let baselineSnapshot: BatchExtractionSnapshot
    let targetSnapshot: BatchExtractionSnapshot
    try {
      baselineSnapshot = await extractionModule.readBatch({
        projectContextId,
        batchExtractionId: baselineBatchId,
      })
      targetSnapshot =
        baselineBatchId === targetBatchId
          ? baselineSnapshot
          : await extractionModule.readBatch({
              projectContextId,
              batchExtractionId: targetBatchId,
            })
    } catch (error) {
      unavailableUnlessNotFound(error, 'Batch Extraction was not found.')
    }

    const baselineMemberByDoc = new Map(
      baselineSnapshot.members.map((member) => [member.sourceDocumentId, member]),
    )
    const extractionIds: string[] = []
    for (const targetMember of targetSnapshot.members) {
      const baseMember = baselineMemberByDoc.get(targetMember.sourceDocumentId)
      if (!baseMember) continue
      if (!canCompareBatchMember(baseMember) || !canCompareBatchMember(targetMember)) continue
      extractionIds.push(baseMember.extractionId)
      if (targetMember.extractionId !== baseMember.extractionId) {
        extractionIds.push(targetMember.extractionId)
      }
    }

    const [pagesMap, baselineSchemaRecord, targetSchemaRecord, projectWithDocs] = await Promise.all([
      readComparePages(extractionIds).catch((cause) => {
        throw persistenceUnavailable(cause)
      }),
      store
        .getSchemaRevision(
          projectContextId,
          baselineSnapshot.extractionSchemaId,
          baselineSnapshot.schemaRevisionId,
        )
        .catch((cause) => {
          throw persistenceUnavailable(cause)
        }),
      baselineSnapshot.schemaRevisionId === targetSnapshot.schemaRevisionId
        ? Promise.resolve(null)
        : store
            .getSchemaRevision(
              projectContextId,
              targetSnapshot.extractionSchemaId,
              targetSnapshot.schemaRevisionId,
            )
            .catch((cause) => {
              throw persistenceUnavailable(cause)
            }),
      store.getProjectContextWithDocuments(projectContextId).catch((cause) => {
        throw persistenceUnavailable(cause)
      }),
    ])

    const resolvedTargetSchemaRecord =
      baselineSnapshot.schemaRevisionId === targetSnapshot.schemaRevisionId
        ? baselineSchemaRecord
        : targetSchemaRecord
    const baselineSchema = baselineSchemaRecord
      ? schemaRevisionSchema.parse(revisionDto(baselineSchemaRecord))
      : null
    const targetSchema = resolvedTargetSchemaRecord
      ? schemaRevisionSchema.parse(revisionDto(resolvedTargetSchemaRecord))
      : null

    const docNames = new Map(
      (projectWithDocs?.sourceDocuments ?? []).map((doc) => [doc.sourceDocumentId, doc.name]),
    )
    const documentName = (sourceDocumentId: string) => docNames.get(sourceDocumentId) ?? sourceDocumentId

    const inputs = {
      baseline: batchDto(baselineSnapshot),
      target: batchDto(targetSnapshot),
      baselinePages: pagesMap,
      targetPages: pagesMap,
      baselineSchema,
      targetSchema,
      documentName,
    }
    const generatedAt = new Date().toISOString()
    const project = (basis: ComparisonBasisDto) => {
      const comparison = diffBatchExtractions({ ...inputs, basis })
      return {
        baselineBatchId: baselineSnapshot.batchExtractionId,
        targetBatchId: targetSnapshot.batchExtractionId,
        basis,
        baselineSchema,
        targetSchema,
        columns: comparison.columns.map((column) => ({
          fieldId: column.fieldId,
          name: column.name,
          displayName: column.displayName,
          document: column.document,
          schemaChangeKind: column.schemaChange?.kind ?? null,
        })),
        rows: comparison.rows.map((row) => {
          const basePage = row.baselineMember
            ? pagesMap.get(row.baselineMember.extractionId) ?? null
            : null
          const targetPage = row.targetMember
            ? pagesMap.get(row.targetMember.extractionId) ?? null
            : null
          return {
            sourceDocumentId: row.sourceDocumentId,
            name: row.name,
            alignment: row.alignment,
            ...(row.unavailableReason ? { unavailableReason: row.unavailableReason } : {}),
            baselineExtractionId: row.baselineMember?.extractionId ?? null,
            targetExtractionId: row.targetMember?.extractionId ?? null,
            baselineSnapshotVersion: basePage?.snapshotVersion ?? null,
            baselineFeedbackVersion: basePage?.feedbackVersion ?? null,
            targetSnapshotVersion: targetPage?.snapshotVersion ?? null,
            targetFeedbackVersion: targetPage?.feedbackVersion ?? null,
            cells: Object.fromEntries(row.cells.entries()),
            changedCount: row.changedCount,
            missingBaseline: row.missingBaseline,
            missingTarget: row.missingTarget,
            recordsBaseline: row.recordsBaseline,
            recordsTarget: row.recordsTarget,
          }
        }),
        stats: comparison.stats,
        generatedAt,
      }
    }

    return json(
      batchCompareProjectionsResponseSchema.parse({
        model: project('model'),
        reviewed: project('reviewed'),
      }),
      { headers: noStore },
    )
  }

  const handle = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === COMPARE_ROUTE)
        return await compare(url)
      if (request.method === 'POST' && url.pathname === ESTIMATE_ROUTE)
        return await estimate(request)
      if (request.method === 'POST' && url.pathname === COLLECTION_ROUTE)
        return await open(request)
      if (request.method === 'GET' && url.pathname === COLLECTION_ROUTE)
        return await list(url)
      const itemMatch = ITEM_ROUTE.exec(url.pathname)
      if (request.method === 'GET' && itemMatch)
        return await read(url, itemMatch[1])
      throw new ApiError(404, 'not_found', 'API route not found.')
    } catch (error) {
      return noStoreError(error)
    }
  }

  return { GET: handle, POST: handle }
}
