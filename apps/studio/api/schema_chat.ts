import type { ResearcherProjectStore } from '../../../packages/db/src/project-store.js'
import { studioDbos } from '../server/dbos.js'
import {
  apiErrorResponse,
  assertFormFields,
  parseFormRequest,
} from './_http.js'
import { json, parseTemperature } from './_http.js'
import { expectedModelRoutes, runProjectOperation, type ModelOperationClient } from './_model_operation.js'
import { formChatHistory, formChatMessage, formChatOffer, formContextIdentity, ownedSourceScope } from './_schema_edit.js'
import { ANSWER_SCHEMA_CHAT, type SchemaChatAnswered, type SchemaChatInput } from './_schema_chat_workflow.js'

const FIELDS = [
  'project_context_id',
  'source_representation_revision_id',
  'operation_id',
  'message',
  'history',
  'offer',
  'temperature',
  'expected_models',
] as const

type SchemaChatStore = Pick<ResearcherProjectStore, 'researcherAccountId' | 'getSourceRepresentation' | 'getTemplateRecoveryScope'>

/**
 * A chat message before the first schema as a durable operation: ownership is checked here, in PostgreSQL; the model
 * calls run in the `answerSchemaChat` workflow under the client-minted operation ID, so a repeated POST joins it. The
 * answer is the reply: a question's answer, `instruction` for a message the page keeps for generation, `none` for one
 * that only declines, or `requested` for one that asks Studio to generate, extract or go ahead (ADR 0034).
 */
export function createPostSchemaChat(
  store: SchemaChatStore,
  operations: () => ModelOperationClient = () => studioDbos().admission,
) {
  return async function POST(request: Request): Promise<Response> {
    try {
      const form = await parseFormRequest(request)
      assertFormFields(form, FIELDS)
      const message = formChatMessage(form, 'message')
      const projectContextId = formContextIdentity(form, 'project_context_id')
      const sourceRepresentationRevisionId = formContextIdentity(form, 'source_representation_revision_id')
      const operationId = formContextIdentity(form, 'operation_id')
      const temperature = parseTemperature(form.get('temperature')) ?? null
      const { sourceDocumentId } = await ownedSourceScope(store, projectContextId, sourceRepresentationRevisionId)
      const input: SchemaChatInput = {
        operationId,
        ...expectedModelRoutes(form),
        owner: store.researcherAccountId,
        projectContextId,
        sourceRepresentationRevisionId,
        message,
        history: formChatHistory(form),
        offer: formChatOffer(form),
        temperature,
      }
      const workflowID = `chat:${operationId}`
      const result = await runProjectOperation<SchemaChatAnswered>(operations(), store, request.signal, {
        workflowName: ANSWER_SCHEMA_CHAT,
        workflowID,
        input,
        attributes: { projectContextId, sourceDocumentId, sourceRepresentationRevisionId },
      }, () => ownedSourceScope(store, projectContextId, sourceRepresentationRevisionId))
      return json(result.reply)
    } catch (error) {
      return apiErrorResponse(error)
    }
  }
}

export function createResearcherApiHandlers(
  store: ResearcherProjectStore,
): Readonly<
  Record<string, (request: Request) => Response | Promise<Response>>
> {
  return { POST: createPostSchemaChat(store) }
}
