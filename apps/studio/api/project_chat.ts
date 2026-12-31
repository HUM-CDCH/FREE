import type { ProjectChatEntryRecord as StoredEntry, ResearcherProjectStore } from 'db'
import { studioDbos } from '../server/dbos.js'
import { CHAT_OPERATION_WORKFLOW_ID, INTERACTIVE_PREFIXES, MODEL_OPERATION_WORKFLOW_ID } from '../shared/modelOperation.contract.js'
import { withTemplateWrite, type ModelOperationClient } from './_model_operation.js'
import { canonicalUuidSchema } from '../shared/projectContext.contract.js'
import {
  PROJECT_CHAT_READ_LIMIT,
  projectChatAppendRequestSchema,
  projectChatEntrySchema,
  projectChatResponseSchema,
} from '../shared/projectChat.contract.js'
import { ApiError, json, noStore, noStoreError, parseJsonRequest, persistenceUnavailable } from './_http.js'

const ROUTE = /^\/api\/project-contexts\/([^/]+)\/chat(?:\/([^/]+))?$/

/** The Project Context and, for DELETE, the entry the path names, each a canonical UUID. */
function target(request: Request): { projectContextId: string; entryId: string | null } {
  const match = ROUTE.exec(new URL(request.url).pathname)
  if (!match) throw new ApiError(404, 'not_found', 'Project chat route was not found.')
  const [, projectContextId = '', entryId = null] = match
  if (!canonicalUuidSchema.safeParse(projectContextId).success || (entryId !== null && !canonicalUuidSchema.safeParse(entryId).success))
    throw new ApiError(422, 'invalid_request', 'The Project Context and chat entry IDs must be canonical lowercase UUIDs.')
  return { projectContextId, entryId }
}

const missing = () => new ApiError(404, 'not_found', 'Project Context was not found.')

/** Every saved entry must satisfy the current chat contract. */
const entries = (stored: readonly StoredEntry[]) => stored.map(({ projectChatEntryId, position, entry, createdAt }) => {
  const parsed = projectChatEntrySchema.safeParse(entry)
  if (!parsed.success) throw persistenceUnavailable(parsed.error)
  return { projectChatEntryId, position, entry: parsed.data, createdAt: createdAt.toISOString() }
})

/**
 * A Project Context's chat, kept with the project so it outlives the page that showed it: GET reads its latest entries,
 * POST appends, DELETE on an entry removes the one kind a researcher can take back (a kept instruction), and DELETE on
 * the chat clears it all. Owner-scoped like every project read.
 */
export function createResearcherApiHandlers(
  store: Pick<ResearcherProjectStore, 'researcherAccountId' | 'getTemplateRecoveryScope' | 'listProjectChatEntries'
    | 'appendProjectChatEntries' | 'deleteProjectChatEntry' | 'clearProjectChatEntries'>,
  operations: () => ModelOperationClient = () => studioDbos().admission,
): Readonly<Record<string, (request: Request) => Response | Promise<Response>>> {
  const unavailable = (cause: unknown): never => { throw persistenceUnavailable(cause) }
  return {
    GET: async (request) => {
      try {
        const { projectContextId, entryId } = target(request)
        if (entryId !== null) throw new ApiError(404, 'not_found', 'Project chat route was not found.')
        const stored = await store.listProjectChatEntries(projectContextId, PROJECT_CHAT_READ_LIMIT).catch(unavailable)
        if (!stored) throw missing()
        return json(projectChatResponseSchema.parse({ entries: entries(stored) }), { headers: noStore })
      } catch (error) {
        return noStoreError(error)
      }
    },
    POST: async (request) => {
      try {
        const { projectContextId, entryId } = target(request)
        if (entryId !== null) throw new ApiError(404, 'not_found', 'Project chat route was not found.')
        const body = projectChatAppendRequestSchema.safeParse(await parseJsonRequest(request))
        if (!body.success) throw new ApiError(422, 'invalid_request', 'entries must list chat entries to append.')
        const stored = await store.appendProjectChatEntries(projectContextId, body.data.entries).catch(unavailable)
        if (!stored) throw missing()
        return json(projectChatResponseSchema.parse({ entries: entries(stored) }), { status: 201, headers: noStore })
      } catch (error) {
        return noStoreError(error)
      }
    },
    DELETE: async (request) => {
      try {
        const { projectContextId, entryId } = target(request)
        if (entryId === null) {
          if (!(await store.getTemplateRecoveryScope(projectContextId).catch(unavailable))) throw missing()
          const client = operations()
          // No admission may slip between checking for live work and retiring the old results.
          // An unrelated batch neither blocks this action nor gets stopped by it.
          const cleared = await withTemplateWrite(client, projectContextId, async () => {
            const active = await client.listWorkflows({
              authenticatedUser: store.researcherAccountId, attributes: { projectContextId },
              workflow_id_prefix: [...INTERACTIVE_PREFIXES], status: ['PENDING', 'ENQUEUED', 'DELAYED'],
              loadInput: false, loadOutput: false,
            }).catch(unavailable)
            if (active.some(row => MODEL_OPERATION_WORKFLOW_ID.test(row.workflowID) || CHAT_OPERATION_WORKFLOW_ID.test(row.workflowID)))
              throw new ApiError(409, 'project_busy', 'Wait for the pending reply or template request to finish, or stop it first.')
            return store.clearProjectChatEntries(projectContextId).catch(unavailable)
          })
          if (cleared === null) throw missing()
          return new Response(null, { status: 204, headers: noStore })
        }
        const removed = await store.deleteProjectChatEntry(projectContextId, entryId).catch(unavailable)
        if (removed === null) throw missing()
        if (!removed) throw new ApiError(404, 'not_found', 'Chat entry was not found.')
        return new Response(null, { status: 204, headers: noStore })
      } catch (error) {
        return noStoreError(error)
      }
    },
  }
}
