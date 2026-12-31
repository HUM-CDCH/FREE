import type { GetWorkflowsInput, WorkflowStatus } from '@dbos-inc/dbos-sdk'
import { executionOf, INTERRUPTED_FAILURE, LIVE_WORKFLOW_STATUSES } from 'db'
import { z } from 'zod'
import type { ResearcherProjectStore } from '../../../packages/db/src/project-store.js'
import { STUDIO_APPLICATION, studioDbos } from '../server/dbos.js'
import { CHAT_OPERATION_WORKFLOW_ID, MODEL_OPERATION_PAGE_SIZE as PAGE_SIZE, MODEL_OPERATION_WORKFLOW_ID, type ModelOperation } from '../shared/modelOperation.contract.js'
import { canonicalUuidSchema } from '../shared/projectContext.contract.js'
import { ApiError, json, noStore, noStoreError, persistenceUnavailable } from './_http.js'
import { admissionOrder, operationHistory, sameAdmission, templateRecoveryId, withTemplateWrite, type ModelOperationClient, type OperationResult } from './_model_operation.js'
import type { SchemaEditInput, SchemaEditProposed } from './_schema_edit_workflow.js'
import type { SchemaGenerated, SchemaGenerationInput } from './_schema_generation_workflow.js'

type ModelOperationStore = Pick<ResearcherProjectStore, 'researcherAccountId' | 'modelOperationScopeExists' | 'findSourceDocumentIdsByRevision' | 'getTemplateRecoveryScope'>
const scopeSchema = z.object({ projectContextId: canonicalUuidSchema, extractionSchemaId: canonicalUuidSchema.nullable() }).strict()
const PREFIX = '/api/model-operations'
const notFound = () => new ApiError(404, 'not_found', 'Model operation was not found.')

/** Only legacy operations have to rely on wall time and the ID tie-break. */
function olderThan(a: WorkflowStatus, b: WorkflowStatus): boolean {
  const order = admissionOrder(a) - admissionOrder(b)
  if (order !== 0) return order < 0
  return a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.workflowID < b.workflowID)
}
const newestFirst = (a: WorkflowStatus, b: WorkflowStatus): number => (olderThan(a, b) ? 1 : olderThan(b, a) ? -1 : 0)

/** DBOS orders by wall time before limiting. Select IDs from metadata first and never load more than a
 *  page of model results at once. ID queries need an explicit application as well as the original scope. */
async function withPayload(client: ModelOperationClient, scope: GetWorkflowsInput, rows: WorkflowStatus[]) {
  if (rows.length === 0) return []
  const loaded = await client.listWorkflows({
    ...scope, applicationName: STUDIO_APPLICATION, workflowIDs: rows.map(row => row.workflowID),
    loadInput: true, loadOutput: true,
  })
  return loaded.filter(status => rows.some(row => sameAdmission(row, status)))
}

/** Attributes locate a workflow. Only the project's surviving documents authorize its contents.
 * Older workflows can name the reading only in the recorded input. Edits without a PDF are valid. */
async function survivingSources(
  store: ModelOperationStore, projectContextId: string, rows: WorkflowStatus[], metadataOnly = false,
) {
  const sources = rows.map(row => {
    const attribute = row.attributes?.sourceRepresentationRevisionId
    const input = (row.input?.[0] as SchemaGenerationInput | SchemaEditInput | undefined)?.sourceRepresentationRevisionId
    const revision = attribute ?? input
    if (attribute != null && input !== undefined && attribute !== input) return false
    if (revision == null) {
      if (metadataOnly && input === undefined) return true
      return row.workflowID.startsWith('edit:') && input === null && row.attributes?.sourceDocumentId == null
    }
    return canonicalUuidSchema.safeParse(revision).success ? String(revision) : false
  })
  const ids = [...new Set(sources.filter((id): id is string => typeof id === 'string'))]
  const documents = ids.length ? await store.findSourceDocumentIdsByRevision(projectContextId, ids) : new Map<string, string>()
  return rows.filter((row, i) => {
    const id = sources[i]
    if (typeof id !== 'string') return id === true
    const document = documents.get(id)
    return !!document && (row.attributes?.sourceDocumentId == null || row.attributes.sourceDocumentId === document)
  })
}

async function currentOperations(
  store: ModelOperationStore, projectContextId: string, client: ModelOperationClient, history: GetWorkflowsInput,
) {
  const id = await templateRecoveryId(store, projectContextId)
  const rows = (await client.listWorkflows(history)).filter(row => row.attributes?.templateRecoveryId === id).sort(newestFirst)
  let selected: WorkflowStatus[] = []
  // A deleted PDF can occupy an entire page until the next sweep. Keep paging and recheck
  // earlier pages too. A PDF may disappear while a later payload query is still in flight.
  for (let i = 0; i < rows.length && selected.length < PAGE_SIZE; i += PAGE_SIZE) {
    const page = await survivingSources(store, projectContextId, rows.slice(i, i + PAGE_SIZE), true)
    const loaded = await withPayload(client, history, page)
    const candidates = loaded.filter(row => row.input?.[0] && MODEL_OPERATION_WORKFLOW_ID.test(row.workflowID))
    const visible = await survivingSources(store, projectContextId, [...selected, ...candidates.sort(newestFirst)])
    selected = visible.slice(0, PAGE_SIZE)
  }
  // A concurrent clear can land between the metadata and the payload query.
  if (selected.length && id !== await templateRecoveryId(store, projectContextId)) return []
  return selected.flatMap(status => modelOperationOf(status) ?? [])
}

function finishedProposalBase(status: WorkflowStatus) {
  const result = status.output as OperationResult<SchemaEditProposed> | undefined
  if (status.status !== 'SUCCESS' || !result?.ok || result.response?.status !== 'proposed') return undefined
  return (status.input?.[0] as SchemaEditInput | undefined)?.baseSchemaRevisionId
}

async function discardProposals(
  store: ModelOperationStore, projectContextId: string, client: ModelOperationClient,
  history: GetWorkflowsInput, recorded: WorkflowStatus, base: string, stillVisible: () => Promise<boolean>,
) {
  // A concurrent Discard may already have removed this admission. A new one can reuse the same ID.
  const finished = await client.listWorkflows(history)
  if (!finished.some(row => sameAdmission(row, recorded))) return
  const discarded = [recorded.workflowID]
  const older = finished.filter(status =>
    status.attributes?.templateRecoveryId === recorded.attributes?.templateRecoveryId && olderThan(status, recorded))
  for (let i = 0; i < older.length; i += PAGE_SIZE) {
    const payload = await withPayload(client, history, older.slice(i, i + PAGE_SIZE))
    const page = await survivingSources(store, projectContextId, payload)
    for (const status of page) {
      // DBOS SUCCESS can also be a typed failure, a question or a request for another action.
      if (olderThan(status, recorded) && finishedProposalBase(status) === base) discarded.push(status.workflowID)
    }
  }
  if (await stillVisible()) await client.deleteWorkflows(discarded)
}

/** One workflow as the page sees it. The recorded input names the instruction and base; the output is the outcome. */
export function modelOperationOf(status: WorkflowStatus): ModelOperation | null {
  const match = MODEL_OPERATION_WORKFLOW_ID.exec(status.workflowID)
  const input = status.input?.[0] as (SchemaGenerationInput | SchemaEditInput) | undefined
  if (!match || !input) return null
  const execution = executionOf(status.status)
  const output = status.status === 'SUCCESS' ? status.output as OperationResult<SchemaGenerated | SchemaEditProposed> : null
  const settled: ModelOperation['status'] = execution === 'QUEUED' || execution === 'RUNNING' ? execution : output?.ok ? 'SUCCEEDED' : 'FAILED'
  const failure = settled !== 'FAILED' ? null : output && !output.ok ? { code: output.code, message: output.message } : { ...INTERRUPTED_FAILURE }
  const common = {
    workflowId: status.workflowID,
    operationId: match[2]!,
    status: settled,
    instruction: input.instruction,
    createdAt: new Date(status.createdAt).toISOString(),
    failure,
  }
  const generated = output?.ok ? output as SchemaGenerated : null
  return match[1] === 'suggestion'
    ? { kind: 'generation', ...common, baseSchemaRevisionId: input.baseSchemaRevisionId,
        ...(input as SchemaGenerationInput).recordScope && { recordScope: (input as SchemaGenerationInput).recordScope },
        template: generated?.template ?? null,
        ...(generated?.fieldDescriptions && { fieldDescriptions: [...generated.fieldDescriptions] }),
        sourceCoverage: generated?.sourceCoverage ?? null }
    : { kind: 'proposal', ...common, baseSchemaRevisionId: (input as SchemaEditInput).baseSchemaRevisionId,
        response: output?.ok ? (output as SchemaEditProposed).response : null }
}

/** The workflow ID under `PREFIX/`, decoded, or null: no ID, a nested path or a broken escape is not an operation. */
function decodedTail(pathname: string): string | null {
  if (!pathname.startsWith(`${PREFIX}/`)) return null
  try {
    const tail = decodeURIComponent(pathname.slice(PREFIX.length + 1))
    return tail === '' ? null : tail
  } catch {
    return null
  }
}

export function createModelOperationHandlers(
  store: ModelOperationStore,
  operations: () => ModelOperationClient = () => studioDbos().admission,
) {
  const unavailable = (cause: unknown) => cause instanceof ApiError ? cause : persistenceUnavailable(cause, 'Model operations are unavailable.')
  /** Only PostgreSQL authorizes (spec, *Status and ownership*): the account owns the project, and the schema, when
   *  named, still exists in it. A deleted scope is gone at once, before garbage collection removes its workflows. */
  const inScope = (projectContextId: string, extractionSchemaId: string | null) =>
    store.modelOperationScopeExists(projectContextId, extractionSchemaId).catch((cause) => { throw unavailable(cause) })
  return {
    async GET(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url)
        if (url.pathname !== PREFIX) throw notFound()
        const scope = scopeSchema.safeParse({
          projectContextId: url.searchParams.get('projectContextId'),
          extractionSchemaId: url.searchParams.get('extractionSchemaId'),
        })
        if (!scope.success)
          throw new ApiError(422, 'invalid_request', 'projectContextId (and extractionSchemaId, when named) must be canonical lowercase UUIDs.')
        if (!(await inScope(scope.data.projectContextId, scope.data.extractionSchemaId))) throw notFound()
        const client = operations()
        const history = operationHistory(store.researcherAccountId, scope.data.projectContextId, scope.data.extractionSchemaId)
        const visible = await currentOperations(store, scope.data.projectContextId, client, history)
          .catch((cause) => { throw unavailable(cause) })
        if (visible.length && scope.data.extractionSchemaId && !(await inScope(scope.data.projectContextId, scope.data.extractionSchemaId)))
          throw notFound()
        return json({ operations: visible }, { headers: noStore })
      } catch (error) {
        return noStoreError(error)
      }
    },
    async DELETE(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url)
        const workflowId = decodedTail(url.pathname)
        const match = workflowId === null ? null : MODEL_OPERATION_WORKFLOW_ID.exec(workflowId)
        // A chat question is stopped like a generation or an edit; it has nothing to discard once finished.
        const chat = workflowId !== null && CHAT_OPERATION_WORKFLOW_ID.test(workflowId)
        if ((!match && !chat) || workflowId === null) throw notFound()
        const client = operations()
        const recorded = await client.getWorkflow(workflowId).catch((cause) => { throw unavailable(cause) })
        const projectContextId = recorded?.attributes?.projectContextId
        const extractionSchemaId = (recorded?.attributes?.extractionSchemaId ?? null) as string | null
        if (!recorded || recorded.authenticatedUser !== store.researcherAccountId || typeof projectContextId !== 'string')
          throw notFound()
        const stillVisible = async () => {
          if (!(await inScope(projectContextId, extractionSchemaId))) return false
          if (recorded.attributes?.templateRecoveryId !== await templateRecoveryId(store, projectContextId)) return false
          // Older corrections have only an extraction ID. Keep Stop available for those operations.
          if (workflowId.startsWith('correct:') && recorded.attributes?.sourceRepresentationRevisionId == null) return true
          return (await survivingSources(store, projectContextId, [recorded])).length > 0
        }
        if (!(await stillVisible().catch(cause => { throw unavailable(cause) }))) throw notFound()
        const discardedBase = url.searchParams.get('discardNoteRewritesFor')
        const stopOnly = url.searchParams.has('stopOnly')
        if (stopOnly && discardedBase !== null) throw new ApiError(422, 'invalid_request', 'Choose either Stop or Discard.')
        if (discardedBase !== null) {
          // A late Stop is not a rejection. Only an explicit final decision on
          // this generation can retire it, never another operation on its base.
          const input = recorded.input?.[0] as SchemaGenerationInput | undefined
          if (!canonicalUuidSchema.safeParse(discardedBase).success || match?.[1] !== 'suggestion'
            || recorded.status !== 'SUCCESS' || !(recorded.output as OperationResult<SchemaGenerated> | undefined)?.ok
            || !extractionSchemaId || input?.extractionSchemaId !== extractionSchemaId || input.baseSchemaRevisionId !== discardedBase) {
            throw new ApiError(422, 'invalid_request', 'This operation is not a completed regeneration on the selected revision.')
          }
          await withTemplateWrite(client, projectContextId, async () => {
            const current = await client.getWorkflow(workflowId)
            if (current && sameAdmission(current, recorded) && await stillVisible())
              await client.deleteWorkflows([workflowId])
          }).catch((cause) => { throw unavailable(cause) })
        } else if (LIVE_WORKFLOW_STATUSES.has(recorded.status)) {
          // A Discard followed by another admission can reuse this ID during authorization.
          await withTemplateWrite(client, projectContextId, async () => {
            const current = await client.getWorkflow(workflowId)
            if (current && sameAdmission(current, recorded) && LIVE_WORKFLOW_STATUSES.has(current.status) && await stillVisible())
              await client.cancelWorkflow(workflowId)
          }).catch((cause) => { throw unavailable(cause) })
        } else if (match?.[1] === 'edit' && !stopOnly) {
          const base = finishedProposalBase(recorded)
          if (base) {
            const history: GetWorkflowsInput = {
              ...operationHistory(store.researcherAccountId, projectContextId, extractionSchemaId),
              workflow_id_prefix: 'edit:', status: 'SUCCESS',
            }
            await withTemplateWrite(client, projectContextId, () =>
              discardProposals(store, projectContextId, client, history, recorded, base, stillVisible),
            ).catch((cause) => { throw unavailable(cause) })
          }
        }
        return new Response(null, { status: 204, headers: noStore })
      } catch (error) {
        return noStoreError(error)
      }
    },
  }
}

export function createResearcherApiHandlers(store: ResearcherProjectStore) {
  return createModelOperationHandlers(store)
}
