import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Error as DBOSErrors, type DBOSClient, type WorkflowStatus } from '@dbos-inc/dbos-sdk'
import { INTERRUPTED_FAILURE, type ResearcherProjectStore } from 'db'
import { STUDIO_QUEUE } from '../server/dbos.js'
import { awaitWorkflowOutcome } from '../server/workflowOutcome.js'
import { MODEL_OPERATION_WORKFLOW_ID } from '../shared/modelOperation.contract.js'
import { ApiError, persistenceUnavailable } from './_http.js'

/** Only a digest of the displayed, non-secret destinations enters workflow history. */
export function modelRoutesDigest(displayed: string): string {
  return createHash('sha256').update(displayed).digest('hex')
}

export function expectedModelRoutes(form: FormData): { expectedModels?: string } {
  const displayed = form.get('expected_models')
  if (displayed === null) return {}
  if (typeof displayed !== 'string' || !displayed.length) throw new ApiError(400, 'invalid_request', 'Invalid model selection.')
  return { expectedModels: modelRoutesDigest(displayed) }
}

/** One model call's limit (spec: each call keeps a 10-minute timeout). */
export const MODEL_OPERATION_TIMEOUT_MS = 600_000
/** How long a handler waits for its operation: an edit's two calls plus the 60 s key wait. */
export const OPERATION_WAIT_MS = 25 * 60_000

export type OperationFailure = Readonly<{ status: number; code: string; message: string }>
export type OperationResult<T extends object> = ({ ok: true } & T) | ({ ok: false } & OperationFailure)
export type ModelOperationClient = Pick<DBOSClient, 'enqueue' | 'getWorkflow' | 'listWorkflows' | 'cancelWorkflow' | 'deleteWorkflows'>
export type OperationStart<I> = Readonly<{
  workflowName: string
  workflowID: string
  /** The Project Context owner: recorded as authenticatedUser, which locates the scope but never authorizes it. */
  owner: string
  attributes: Readonly<Record<string, string | null> & { projectContextId: string }>
  /** Read under the same lock as Clear conversation, never serialized as part of the input. */
  readTemplateRecoveryId: () => Promise<string | undefined>
  input: I
}>

export async function templateRecoveryId(
  store: Pick<ResearcherProjectStore, 'getTemplateRecoveryScope'>, projectContextId: string,
): Promise<string | undefined> {
  const scope = await store.getTemplateRecoveryScope(projectContextId).catch(cause => { throw unavailable(cause) })
  if (!scope) throw new ApiError(404, 'not_found', 'Project model context was not found.')
  return scope.templateRecoveryId ?? undefined
}

/** DBOS stamps createdAt with wall time. Older releases had no admission order. */
export function admissionOrder(status: Pick<WorkflowStatus, 'attributes'>): number {
  const order = status.attributes?.admissionOrder
  return typeof order === 'number' && Number.isSafeInteger(order) && order > 0 ? order : 0
}

type OperationIdentity = Pick<WorkflowStatus, 'workflowID' | 'workflowName' | 'authenticatedUser' | 'createdAt' | 'attributes'>

/** Discard releases an ID. Bind reads and cancellations to the original owner, scope and admission order. */
export function sameAdmission(a: OperationIdentity, b: OperationIdentity) {
  return a.workflowID === b.workflowID && a.workflowName === b.workflowName && a.authenticatedUser === b.authenticatedUser &&
    a.createdAt === b.createdAt && isDeepStrictEqual(a.attributes, b.attributes)
}

export function operationHistory(owner: string, projectContextId: string, extractionSchemaId: string | null) {
  return {
    workflow_id_prefix: ['suggestion:', 'edit:'],
    authenticatedUser: owner,
    // DBOS JSONB containment matches an explicit null only for first generations.
    attributes: { projectContextId, extractionSchemaId },
    loadInput: false,
    loadOutput: false,
  }
}

// Studio has a single admission client shared by overlapping Vite hosts. DBOS deletes by ID alone.
// Serialize a project's admissions with the final checks and deletion of finished proposals. No
// model call or wait for a workflow runs in this section. Independent projects never wait on it.
type Admissions = { lastOrder: number; pending: Map<string, Promise<void>> }
const clients = ((globalThis as { [key: symbol]: WeakMap<ModelOperationClient, Admissions> | undefined })[
  Symbol.for('free.studio.templateAdmissions')
] ??= new WeakMap<ModelOperationClient, Admissions>())

export async function withTemplateWrite<T>(
  client: ModelOperationClient, projectContextId: string, write: (state: Admissions) => Promise<T>,
): Promise<T> {
  const state = clients.get(client) ?? { lastOrder: 0, pending: new Map<string, Promise<void>>() }
  clients.set(client, state)
  const previous = state.pending.get(projectContextId)
  const done = Promise.withResolvers<void>()
  state.pending.set(projectContextId, done.promise)
  try {
    await previous
    return await write(state)
  } finally {
    if (state.pending.get(projectContextId) === done.promise) state.pending.delete(projectContextId)
    done.resolve()
  }
}

/** What a model step returns instead of throwing (spec, *Typed results*): an ApiError's own status, code and copy —
 *  FREE's words — and nothing else. A step that rethrew would hand a provider error's cause to DBOS's serializer. */
export function operationFailureOf(error: unknown): OperationFailure {
  if (error instanceof ApiError) return { status: error.status, code: error.code, message: error.message.slice(0, 512) }
  return { status: 500, code: 'unexpected_failure', message: 'An unexpected failure occurred.' }
}

const unavailable = (cause: unknown) => persistenceUnavailable(cause, 'Model operations are unavailable.')
const conflict = () =>
  new ApiError(409, 'operation_conflict', 'This operation ID was already used for a different request. Start a new one.')

/**
 * Workflow-first admission (spec, *No-row operations*): enqueue by name on the studio queue. A reused workflow ID
 * returns the existing workflow (DBOS's default reuse policy), so the recorded input decides: the same request joins
 * it, anything else is 409 — a confirmed failure needs a new operation ID (spec, *Client IDs*).
 */
export async function startOrJoinOperation<I>(client: ModelOperationClient, start: OperationStart<I>): Promise<OperationIdentity> {
  let recoveryId: string | undefined
  let recorded: Awaited<ReturnType<ModelOperationClient['getWorkflow']>>
  async function enqueue(attributes: Record<string, unknown>) {
    await client.enqueue({
      queueName: STUDIO_QUEUE,
      workflowName: start.workflowName,
      workflowID: start.workflowID,
      authenticatedUser: start.owner,
      attributes,
    }, start.input)
    return client.getWorkflow(start.workflowID)
  }
  try {
    const { projectContextId, extractionSchemaId } = start.attributes
    recorded = await withTemplateWrite(client, projectContextId, async state => {
      recoveryId = await start.readTemplateRecoveryId()
      const attributes = { ...start.attributes, ...(recoveryId && { templateRecoveryId: recoveryId }) }
      if (extractionSchemaId === undefined || !MODEL_OPERATION_WORKFLOW_ID.test(start.workflowID)) return enqueue(attributes)
      // Read the persisted maximum after restart or restore. A replay keeps its original attributes.
      const prior = await client.listWorkflows(operationHistory(start.owner, projectContextId, extractionSchemaId))
      const next = prior.reduce((max, status) => Math.max(max, admissionOrder(status)), state.lastOrder) + 1
      if (!Number.isSafeInteger(next)) throw new Error('Template operation order exhausted.')
      state.lastOrder = next
      return enqueue({ ...attributes, admissionOrder: next })
    })
  } catch (cause) {
    // DBOS refuses the enqueue itself when the ID already names another workflow: a conflict, not an outage.
    if (cause instanceof ApiError) throw cause
    if (cause instanceof DBOSErrors.DBOSConflictingWorkflowError) throw conflict()
    throw unavailable(cause)
  }
  if (!recorded || recorded.workflowID !== start.workflowID || recorded.authenticatedUser !== start.owner
    || recorded.workflowName !== start.workflowName || !isDeepStrictEqual(recorded.input?.[0], start.input)
    || recorded.attributes?.templateRecoveryId !== recoveryId) throw conflict()
  return recorded
}

/** These four interactive calls share one conversation. Even an already finished operation can be
 *  replayed, or its reply delayed past a deletion. Reauthorize it just before returning its content. */
export async function runProjectOperation<T extends object>(
  client: ModelOperationClient,
  store: Pick<ResearcherProjectStore, 'researcherAccountId' | 'getTemplateRecoveryScope'>,
  signal: AbortSignal,
  start: Omit<OperationStart<unknown>, 'owner' | 'readTemplateRecoveryId'>,
  verifyContext: () => Promise<unknown>,
) {
  const readTemplateRecoveryId = () => templateRecoveryId(store, start.attributes.projectContextId)
  const admitted = await startOrJoinOperation(client, { ...start, owner: store.researcherAccountId, readTemplateRecoveryId })
  const result = await awaitOperation<T>(client, admitted, signal)
  if (!result.ok) throw new ApiError(result.status, result.code, result.message)
  await verifyContext()
  if (admitted.attributes?.templateRecoveryId !== await readTemplateRecoveryId())
    throw new ApiError(409, 'conversation_cleared', 'The conversation was cleared.')
  return result
}

/** Waits for the operation's typed result without ClientHandle.getResult, which cannot time out. A client abort ends
 *  the wait only: the workflow runs on and a reloaded page finds it (spec, *A client abort only detaches*). */
export async function awaitOperation<T extends object>(
  client: ModelOperationClient,
  admitted: OperationIdentity,
  signal: AbortSignal | undefined,
  waitMs = OPERATION_WAIT_MS,
): Promise<OperationResult<T>> {
  let awaited
  try {
    awaited = await awaitWorkflowOutcome<OperationResult<T>>(client, admitted.workflowID, {
      timeoutMs: waitMs, signal, intervalMs: 250, matches: status => sameAdmission(admitted, status),
    })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw unavailable(cause)
  }
  if (awaited.state === 'finished') return awaited.output
  if (awaited.state === 'timed-out')
    return { ok: false, status: 504, code: 'operation_pending', message: 'The operation is still running. Reload the page to see it when it finishes.' }
  if (awaited.status === 'REPLACED') throw conflict()
  if (awaited.status === 'CANCELLED') return { ok: false, status: 409, code: 'operation_cancelled', message: 'The operation was stopped.' }
  return { ok: false, status: 500, ...INTERRUPTED_FAILURE }
}
