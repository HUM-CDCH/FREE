import {
  ApiError,
  boundedLimit,
  noStoreError,
  json,
  noStore,
  parseJsonRequest,
  persistenceUnavailable,
} from './_http.js'
import {
  PROJECT_CONTEXT_NAME_LIMIT,
  type ResearcherProjectStore,
  type ProjectContextActivitySummary,
} from '../../../packages/db/src/project-store.js'
import {
  canonicalPackageStore,
  type CanonicalArtifactRead,
  type CanonicalPackageDescriptor,
} from '../../../packages/db/src/artifact-store.js'
import {
  RUNNING_BATCH_ID_HEADER,
  canonicalUuidSchema,
  projectContextNameLimit,
  projectContextWriteRequestSchema,
} from '../shared/projectContext.contract.js'
import type { BatchExtractionEstimateBasis } from '../shared/batchExtraction.contract.js'
import { extractionQueueEstimator } from './_extraction_queue.js'
import { cancelScopeWork } from './_scope_cancellation.js'
import { decodeParsedDocument } from 'extraction/parsed-document'

type ProjectContextReadStore = Pick<
  ResearcherProjectStore,
  'listProjectContexts' | 'getProjectContextWithDocuments'
> &
  Partial<
    Pick<
      ResearcherProjectStore,
      | 'researcherAccountId'
      | 'getDocumentReopenSnapshot'
      | 'getSourceRepresentation'
      | 'listRecentActivity'
    >
  >

export type EnrichRunningBatches = (
  projectContexts: Awaited<ReturnType<ResearcherProjectStore['listProjectContexts']>>,
) => Promise<
  ReadonlyMap<
    string,
    { estimatedCompletionAt: string | null; estimateBasis: BatchExtractionEstimateBasis }
  >
>

/** The home page shows the latest events; the read stays small and bounded. */
const RECENT_ACTIVITY_LIMIT = 5
type ReadArtifact = (
  descriptor: CanonicalPackageDescriptor,
  artifact: 'source',
) => Promise<CanonicalArtifactRead>

/** The same snapshot provides the PDF revision for batch review and the optional page count. */
async function sourceDocumentReading(
  store: ProjectContextReadStore,
  readArtifact: ReadArtifact,
  projectContextId: string,
  sourceDocumentId: string,
): Promise<{ sourceRepresentationRevisionId?: string; pageCount: number | null }> {
  let sourceRepresentationRevisionId: string | undefined
  try {
    const snapshot = await store.getDocumentReopenSnapshot?.(projectContextId, sourceDocumentId)
    if (!snapshot) return { pageCount: null }
    sourceRepresentationRevisionId = snapshot.sourceRepresentation.sourceRepresentationId
    const descriptor = await store.getSourceRepresentation?.(projectContextId, sourceRepresentationRevisionId)
    if (descriptor) {
      const artifact = await readArtifact(descriptor, 'source')
      const pageCount = decodeParsedDocument(
        JSON.parse(new TextDecoder().decode(artifact.bytes)) as unknown,
      ).page_count
      return { sourceRepresentationRevisionId, pageCount }
    }
  } catch {
    // A missing artifact must not hide a known revision or prevent listing other documents.
  }
  return { sourceRepresentationRevisionId, pageCount: null }
}

function projectId(pathname: string): string | null {
  const match = /^\/api\/project-contexts\/([^/]+)$/.exec(pathname)
  return match?.[1] ?? null
}

/** The one place a pathname identity becomes a validated Project Context id. */
function validProjectId(id: string): string {
  if (!canonicalUuidSchema.safeParse(id).success)
    throw new ApiError(
      422,
      'invalid_request',
      'projectContextId must be a canonical lowercase UUID.',
    )
  return id
}

/** A parameterized write names exactly one Project Context. */
function selectedProjectId(url: URL): string {
  const id = projectId(url.pathname)
  if (id === null)
    throw new ApiError(404, 'not_found', 'Project Context route was not found.')
  return validProjectId(id)
}

async function requestedName(request: Request): Promise<string> {
  const parsed = projectContextWriteRequestSchema.safeParse(
    await parseJsonRequest(request),
  )
  if (!parsed.success)
    throw new ApiError(
      422,
      'invalid_request',
      `name must be 1 to ${projectContextNameLimit} characters after trimming.`,
    )
  return parsed.data.name
}

if (projectContextNameLimit !== PROJECT_CONTEXT_NAME_LIMIT)
  throw new Error('Project Context name limits must match.')

export function createGetProjectContexts(
  store: ProjectContextReadStore,
  readArtifact: ReadArtifact = canonicalPackageStore.read,
  enrichRunningBatches?: EnrichRunningBatches,
) {
  return async function getProjectContexts(
    request: Request,
  ): Promise<Response> {
    try {
      const url = new URL(request.url)
      const id = projectId(url.pathname)
      if (id === null) {
        const [rawProjectContexts, recentActivity] = await Promise.all([
          store.listProjectContexts(url.searchParams.has('limit') ? boundedLimit(url) : undefined),
          store.listRecentActivity?.(RECENT_ACTIVITY_LIMIT) ?? [],
        ]).catch((cause) => {
          throw persistenceUnavailable(cause)
        })
        const enrichment =
          enrichRunningBatches &&
          rawProjectContexts.some((project) => project.summary.runningBatch !== null)
            ? await enrichRunningBatches(rawProjectContexts).catch(() => null)
            : null
        const includeBatchId = request.headers.get(RUNNING_BATCH_ID_HEADER) === '1'
        const projectContexts = rawProjectContexts.map((project) => {
          // New clients bind Stop to the same batch used for progress. Older
          // clients still expect only counts and an optional estimate.
          const visible = (summary: ProjectContextActivitySummary) => {
            const running = summary.runningBatch
            if (!running) return summary
            const eta = running.batchExtractionId === project.summary.runningBatch?.batchExtractionId
              ? enrichment?.get(project.projectContextId) : undefined
            return { ...summary, runningBatch: {
              ...(includeBatchId && { batchExtractionId: running.batchExtractionId }),
              completedMemberCount: running.completedMemberCount, memberCount: running.memberCount,
              ...(running.paused ? { estimatedCompletionAt: null, estimateBasis: 'paused' } : eta),
            } }
          }
          return {
            ...project,
            summary: visible(project.summary),
            templateSummaries: project.templateSummaries?.map(item => ({ ...item, summary: visible(item.summary) })),
          }
        })
        return json({ projectContexts, recentActivity }, { headers: noStore })
      }
      const projectContext = await store
        .getProjectContextWithDocuments(validProjectId(id))
        .catch((cause) => {
          throw persistenceUnavailable(cause)
        })
      if (!projectContext)
        throw new ApiError(404, 'not_found', 'Project Context was not found.')
      const sourceDocuments = await Promise.all(
        projectContext.sourceDocuments.map(async (document) => ({
          ...document,
          ...await sourceDocumentReading(
            store,
            readArtifact,
            id,
            document.sourceDocumentId,
          ),
        })),
      )
      return json(
        { projectContext: projectContext.projectContext, sourceDocuments },
        { headers: noStore },
      )
    } catch (error) {
      return noStoreError(error)
    }
  }
}

export function createProjectContextWrites(
  store: Pick<
    ResearcherProjectStore,
    'createProjectContext' | 'renameProjectContext' | 'deleteProjectContext'
  >,
  cancelWork: typeof cancelScopeWork = cancelScopeWork,
) {
  const POST = async (request: Request): Promise<Response> => {
    try {
      if (new URL(request.url).pathname !== '/api/project-contexts')
        throw new ApiError(
          404,
          'not_found',
          'Project Context route was not found.',
        )
      const name = await requestedName(request)
      const projectContext = await store
        .createProjectContext(name)
        .catch((cause) => {
          throw persistenceUnavailable(cause)
        })
      return json({ projectContext }, { status: 201, headers: noStore })
    } catch (error) {
      return noStoreError(error)
    }
  }

  const PATCH = async (request: Request): Promise<Response> => {
    try {
      const id = selectedProjectId(new URL(request.url))
      const name = await requestedName(request)
      const projectContext = await store
        .renameProjectContext(id, name)
        .catch((cause) => {
          throw persistenceUnavailable(cause)
        })
      if (!projectContext)
        throw new ApiError(404, 'not_found', 'Project Context was not found.')
      return json({ projectContext }, { headers: noStore })
    } catch (error) {
      return noStoreError(error)
    }
  }

  const DELETE = async (request: Request): Promise<Response> => {
    try {
      const id = selectedProjectId(new URL(request.url))
      const deleted = await store.deleteProjectContext(id).catch((cause) => {
        throw persistenceUnavailable(cause)
      })
      if (!deleted)
        throw new ApiError(404, 'not_found', 'Project Context was not found.')
      await cancelWork({ projectContextId: id }).catch(() => {
        console.warn('Could not stop all Project Context work after deletion; garbage collection will retry.')
      })
      return new Response(null, { status: 204, headers: noStore })
    } catch (error) {
      return noStoreError(error)
    }
  }

  return { POST, PATCH, DELETE }
}

export function createResearcherApiHandlers(
  store: ResearcherProjectStore,
): Readonly<
  Record<string, (request: Request) => Response | Promise<Response>>
> {
  return {
    GET: createGetProjectContexts(
      store,
      canonicalPackageStore.read,
      extractionQueueEstimator.enrichRunningBatches,
    ),
    ...createProjectContextWrites(store),
  }
}
