import { createDurableRepository, DurableNotFound } from 'extraction/durable'
import type { ResearcherProjectStore } from '../../../packages/db/src/project-store.js'
import { studioDbos } from '../server/dbos.js'
import { ApiError, apiErrorResponse, assertFormFields, json, parseFormRequest, parseTemperature } from './_http.js'
import { expectedModelRoutes, runProjectOperation, type ModelOperationClient } from './_model_operation.js'
import { PROPOSE_RESULT_CORRECTIONS, type ResultCorrectionInput, type ResultCorrectionProposed } from './_result_correction_workflow.js'
import { formChatHistory, formChatMessage, formContextIdentity } from './_schema_edit.js'
import { chatViewSchema, type ChatView } from '../shared/schemaChat.contract.js'

const FIELDS = ['extraction_id', 'snapshot_version', 'operation_id', 'message', 'history', 'temperature', 'view', 'expected_models'] as const

type ResultHead = Readonly<{
  projectId: string; sourceRevisionId: string; sourceDocumentId?: string; snapshotVersion: number; feedbackVersion: number
}>

/** The snapshot named, or the latest one; refused while there is none. */
function snapshotOf(form: FormData, head: ResultHead): number {
  const named = form.get('snapshot_version')
  if (named === null || named === '') {
    if (head.snapshotVersion === 0) throw new ApiError(409, 'no_results', 'This Extraction has no saved values to change yet.')
    return head.snapshotVersion
  }
  const version = typeof named === 'string' && /^\d+$/.test(named) ? Number(named) : NaN
  if (!Number.isSafeInteger(version) || version < 1 || version > head.snapshotVersion)
    throw new ApiError(422, 'invalid_request', 'snapshot_version must name a saved result snapshot.')
  return version
}

/** Where the message was said (ADR 0040), if the page says: a hint whether it is about a field or a value (ADR 0043). */
function formView(form: FormData): ChatView | null {
  const view = form.get('view')
  if (view === null || view === '') return null
  const parsed = chatViewSchema.safeParse(view)
  if (!parsed.success) throw new ApiError(422, 'invalid_request', 'view must be chat, template or results.')
  return parsed.data
}

/**
 * A chat message that corrects particular values of a result, as a durable operation (ADR 0035): ownership is checked
 * here, the snapshot and decision versions pinned, and the model call runs in the `proposeResultCorrections` workflow
 * under the client-minted operation ID, so a repeated POST joins it. The reply is the proposal; nothing is saved.
 */
export function createPostResultChat(
  store: Pick<ResearcherProjectStore, 'researcherAccountId' | 'getTemplateRecoveryScope'>,
  readHead: (extractionId: string) => Promise<ResultHead> = (id) => createDurableRepository(store.researcherAccountId).read(id),
  operations: () => ModelOperationClient = () => studioDbos().admission,
) {
  return async function POST(request: Request): Promise<Response> {
    try {
      const form = await parseFormRequest(request)
      assertFormFields(form, FIELDS)
      const message = formChatMessage(form, 'message')
      const extractionId = formContextIdentity(form, 'extraction_id')
      const operationId = formContextIdentity(form, 'operation_id')
      const readOwnedHead = () => readHead(extractionId).catch((error: unknown) => {
        if (error instanceof DurableNotFound) throw new ApiError(404, 'not_found', 'That Extraction was not found.')
        throw error
      })
      const head = await readOwnedHead()
      const input: ResultCorrectionInput = {
        operationId,
        ...expectedModelRoutes(form),
        owner: store.researcherAccountId,
        extractionId,
        snapshotVersion: snapshotOf(form, head),
        feedbackVersion: head.feedbackVersion,
        message,
        history: formChatHistory(form),
        temperature: parseTemperature(form.get('temperature')) ?? null,
        view: formView(form),
      }
      const workflowID = `correct:${operationId}`
      const result = await runProjectOperation<ResultCorrectionProposed>(operations(), store, request.signal, {
        workflowName: PROPOSE_RESULT_CORRECTIONS,
        workflowID,
        input,
        attributes: {
          projectContextId: head.projectId, extractionId, sourceRepresentationRevisionId: head.sourceRevisionId,
          ...(head.sourceDocumentId && { sourceDocumentId: head.sourceDocumentId }),
        },
      }, readOwnedHead)
      return json(result.proposal)
    } catch (error) {
      return apiErrorResponse(error)
    }
  }
}

export function createResearcherApiHandlers(
  store: ResearcherProjectStore,
): Readonly<Record<string, (request: Request) => Response | Promise<Response>>> {
  return { POST: createPostResultChat(store) }
}
