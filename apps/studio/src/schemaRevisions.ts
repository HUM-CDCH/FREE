import { authenticatedFetch } from './auth/authenticatedFetch.ts'
import type { RecordScope, SchemaDefinition } from 'extraction/schema'
import type { ReconcilableServerRevision } from './schemaSaveCoordinator'
import {
  extractionSchemaListResponseSchema,
  extractionSchemaResponseSchema,
  schemaRevisionListResponseSchema,
  schemaRevisionResponseSchema,
  schemaRevisionSchema,
  type SchemaRevision,
  type SchemaRevisionSummary,
} from '../shared/schemaRevision.contract'
import type { SourceCoverage } from '../shared/schemaSuggestionSource.contract'
import { isRecord } from '../shared/template'

export class SchemaRevisionConflictError extends Error {
  readonly currentRevision: SchemaRevision

  constructor(currentRevision: SchemaRevision) {
    super('The Current Template Revision has changed.')
    this.name = 'SchemaRevisionConflictError'
    this.currentRevision = currentRevision
  }
}

/** Thrown by `deleteExtractionSchema` when it's refused because the schema
 *  still has Extractions and the caller didn't pass `force` — distinct from
 *  the generic `Error` `failure()` throws so the UI can offer a second,
 *  explicit "delete anyway" confirmation instead of just showing the raw
 *  message. */
export class ExtractionSchemaHasExtractionsError extends Error {
  constructor() {
    super(
      'This Extraction Template has Extractions. Delete it anyway to remove them too.',
    )
    this.name = 'ExtractionSchemaHasExtractionsError'
  }
}

export class SchemaRevisionRequestError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null, message: string) {
    super(message)
    this.name = 'SchemaRevisionRequestError'
    this.status = status
    this.code = code
  }
}

export type SchemaMutationEvent = {
  projectContextId: string
  kind: 'revision' | 'stabilised' | 'deleted' | 'created'
  extractionSchemaId?: string
  schemaRevisionId?: string
  revision?: ReconcilableServerRevision
  name?: string
}

export type SchemaSyncEvent =
  | SchemaMutationEvent
  | {
      projectContextId: string | null
      kind: 'focus'
    }

export type SchemaSyncListener = (event: SchemaSyncEvent) => void

export type PendingSchemaDisposal = {
  finish(writePromise: Promise<unknown> | null): void
  cancel(): void
}

const pendingWrites = new Map<string, Set<Promise<unknown>>>()
const pendingDisposals = new Map<string, Set<Promise<void>>>()

export function trackSchemaWrite<T>(
  projectContextId: string,
  promise: Promise<T>,
): Promise<T> {
  let writes = pendingWrites.get(projectContextId)
  if (!writes) {
    writes = new Set()
    pendingWrites.set(projectContextId, writes)
  }
  writes.add(promise)
  const cleanup = () => {
    const current = pendingWrites.get(projectContextId)
    current?.delete(promise)
    if (current?.size === 0) pendingWrites.delete(projectContextId)
  }
  void promise.then(cleanup, cleanup)
  return promise
}

export function beginPendingSchemaDisposal(
  projectContextId: string,
): PendingSchemaDisposal {
  const { promise, resolve } = Promise.withResolvers<void>()
  let disposals = pendingDisposals.get(projectContextId)
  if (!disposals) {
    disposals = new Set()
    pendingDisposals.set(projectContextId, disposals)
  }
  disposals.add(promise)
  let settled = false
  const release = () => {
    if (settled) return
    settled = true
    const current = pendingDisposals.get(projectContextId)
    current?.delete(promise)
    if (current?.size === 0) pendingDisposals.delete(projectContextId)
    resolve()
  }
  return {
    finish(writePromise: Promise<unknown> | null) {
      if (settled) return
      if (writePromise) trackSchemaWrite(projectContextId, writePromise)
      release()
    },
    cancel() {
      release()
    },
  }
}

export async function awaitPendingSchemaWrites(
  projectContextId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  while (
    (pendingDisposals.get(projectContextId)?.size ?? 0) > 0 ||
    (pendingWrites.get(projectContextId)?.size ?? 0) > 0
  ) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const batch = [
      ...(pendingDisposals.get(projectContextId) ?? []),
      ...(pendingWrites.get(projectContextId) ?? []),
    ]
    if (!signal) {
      await Promise.allSettled(batch)
      continue
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        reject(new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void Promise.allSettled(batch).then(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
      )
    })
  }
}

const projectSyncListeners = new Map<string, Set<SchemaSyncListener>>()
const globalSyncListeners = new Set<SchemaSyncListener>()
let totalSyncSubscribers = 0
let lastFocusNotifyAt = -Infinity
const FOCUS_DEDUPE_MS = 50

function notifyFocusListeners() {
  const now = Date.now()
  if (now - lastFocusNotifyAt < FOCUS_DEDUPE_MS) return
  lastFocusNotifyAt = now
  for (const [projectContextId, listeners] of projectSyncListeners) {
    for (const listener of [...listeners]) {
      listener({ projectContextId, kind: 'focus' })
    }
  }
  for (const listener of [...globalSyncListeners]) {
    listener({ projectContextId: null, kind: 'focus' })
  }
}

function handleWindowFocus() {
  notifyFocusListeners()
}

function handleVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    notifyFocusListeners()
  }
}

function attachFocusSync() {
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleWindowFocus)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
}

function detachFocusSync() {
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', handleWindowFocus)
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  lastFocusNotifyAt = -Infinity
}

export function notifySchemaMutation(event: SchemaMutationEvent): void {
  const listeners = projectSyncListeners.get(event.projectContextId)
  if (listeners) {
    for (const listener of [...listeners]) {
      listener(event)
    }
  }
  for (const listener of [...globalSyncListeners]) {
    listener(event)
  }
}

export function subscribeProjectSchemaSync(
  projectContextId: string | null,
  listener: SchemaSyncListener,
): () => void {
  if (projectContextId === null) {
    globalSyncListeners.add(listener)
  } else {
    let listeners = projectSyncListeners.get(projectContextId)
    if (!listeners) {
      listeners = new Set()
      projectSyncListeners.set(projectContextId, listeners)
    }
    listeners.add(listener)
  }
  totalSyncSubscribers += 1
  if (totalSyncSubscribers === 1) {
    attachFocusSync()
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    if (projectContextId === null) {
      globalSyncListeners.delete(listener)
    } else {
      const listeners = projectSyncListeners.get(projectContextId)
      listeners?.delete(listener)
      if (listeners?.size === 0) {
        projectSyncListeners.delete(projectContextId)
      }
    }
    totalSyncSubscribers = Math.max(0, totalSyncSubscribers - 1)
    if (totalSyncSubscribers === 0) {
      detachFocusSync()
    }
  }
}

export async function listExtractionSchemas(
  projectContextId: string,
  limit?: number,
  signal?: AbortSignal,
) {
  await awaitPendingSchemaWrites(projectContextId, signal)
  // A bounded call asks for just that many. Selectors and lookups without
  // a limit need every page, including previously selected older templates.
  const pageSize = limit ?? 20
  const read = async (offset: number) => {
    const query = new URLSearchParams({ projectContextId, limit: String(pageSize) })
    if (offset) query.set('offset', String(offset))
    const response = await authenticatedFetch(`/api/extraction-schemas?${query}`, { signal })
    const value = await body(response)
    if (!response.ok) throw failure(value, response.status)
    return extractionSchemaListResponseSchema.parse(value).extractionSchemas
  }
  let page = await read(0)
  if (limit !== undefined || page.length < pageSize) return page
  const schemas = new Map(page.map(schema => [schema.extractionSchemaId, schema]))
  for (let offset = pageSize; page.length === pageSize; offset += pageSize) {
    page = await read(offset)
    const previous = schemas.size
    for (const schema of page) schemas.set(schema.extractionSchemaId, schema)
    if (page.length && schemas.size === previous)
      throw new Error('The template list changed while it was loading. Reload it to continue.')
  }
  return [...schemas.values()]
}

/** With `expectedName` the server renames only while the schema still carries that name, and otherwise answers the
 *  schema's name as it stands. */
export async function renameExtractionSchema(
  projectContextId: string,
  extractionSchemaId: string,
  name: string,
  signal?: AbortSignal,
  expectedName?: string,
) {
  const response = await authenticatedFetch(`/api/extraction-schemas/${extractionSchemaId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(expectedName === undefined ? { projectContextId, name } : { projectContextId, name, expectedName }),
    signal,
  })
  const value = await body(response)
  if (!response.ok) throw failure(value, response.status)
  return extractionSchemaResponseSchema.parse(value).extractionSchema
}

export function deleteExtractionSchema(
  projectContextId: string,
  extractionSchemaId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  return trackSchemaWrite(
    projectContextId,
    (async () => {
      const query = new URLSearchParams({ projectContextId })
      if (options.force) query.set('force', 'true')
      const response = await authenticatedFetch(
        `/api/extraction-schemas/${extractionSchemaId}?${query}`,
        { method: 'DELETE', signal: options.signal },
      )
      if (response.status === 204) {
        notifySchemaMutation({
          projectContextId,
          kind: 'deleted',
          extractionSchemaId,
        })
        return
      }
      const value = await body(response)
      if (
        response.status === 409 &&
        isRecord(value) &&
        isRecord(value.error) &&
        value.error.code === 'extraction_schema_has_extractions'
      )
        throw new ExtractionSchemaHasExtractionsError()
      throw failure(value, response.status)
    })(),
  )
}

async function body(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}

function failure(value: unknown, status: number): SchemaRevisionRequestError {
  const error = isRecord(value) && isRecord(value.error) ? value.error : null
  const code = error && typeof error.code === 'string' ? error.code : null
  return new SchemaRevisionRequestError(
    status,
    code,
    code !== null && typeof error?.message === 'string'
      ? `${code}: ${error.message}`
      : `Template Revision request failed (HTTP ${status})`,
  )
}

export async function listSchemaRevisions(
  projectContextId: string,
  extractionSchemaId: string,
  limit = 20,
  signal?: AbortSignal,
  beforeRevisionNumber?: number,
): Promise<SchemaRevisionSummary[]> {
  await awaitPendingSchemaWrites(projectContextId, signal)
  const query = new URLSearchParams({
    projectContextId,
    extractionSchemaId,
    limit: String(limit),
  })
  if (beforeRevisionNumber !== undefined) query.set('beforeRevisionNumber', String(beforeRevisionNumber))
  const response = await authenticatedFetch(`/api/schema-revisions?${query}`, { signal })
  const value = await body(response)
  if (!response.ok) throw failure(value, response.status)
  return schemaRevisionListResponseSchema.parse(value).revisions
}

export async function getSchemaRevision(
  projectContextId: string,
  extractionSchemaId: string,
  schemaRevisionId: string,
  signal?: AbortSignal,
): Promise<SchemaRevision> {
  await awaitPendingSchemaWrites(projectContextId, signal)
  const query = new URLSearchParams({ projectContextId, extractionSchemaId })
  const response = await authenticatedFetch(`/api/schema-revisions/${schemaRevisionId}?${query}`,
  { signal },)
  const value = await body(response)
  if (!response.ok) throw failure(value, response.status)
  return schemaRevisionResponseSchema.parse(value).revision
}

export async function fetchCurrentSchemaHead(
  projectContextId: string,
  extractionSchemaId?: string | null,
  signal?: AbortSignal,
): Promise<{ revision: SchemaRevision; name: string } | null> {
  try {
    if (extractionSchemaId) {
      const schemas = await listExtractionSchemas(projectContextId, undefined, signal)
      const schema = schemas.find((item) => item.extractionSchemaId === extractionSchemaId)
      if (!schema) return null
      const revisions = await listSchemaRevisions(projectContextId, extractionSchemaId, 1, signal)
      const latest = revisions[0]
      if (!latest) return null
      const revision = await getSchemaRevision(
        projectContextId,
        extractionSchemaId,
        latest.schemaRevisionId,
        signal,
      )
      return { revision, name: schema.name }
    }
    const schemas = await listExtractionSchemas(projectContextId, 1, signal)
    const latest = schemas[0]
    if (!latest?.currentRevision) return null
    const revision = await getSchemaRevision(
      projectContextId,
      latest.extractionSchemaId,
      latest.currentRevision.schemaRevisionId,
      signal,
    )
    return { revision, name: latest.name }
  } catch (error) {
    if (error instanceof SchemaRevisionRequestError && error.status === 404) {
      return null
    }
    throw error
  }
}

async function writeSchemaRevision(
  request: object,
  signal?: AbortSignal,
): Promise<SchemaRevision> {
  const response = await authenticatedFetch('/api/schema-revisions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(request),
    signal,
  })
  const value = await body(response)
  if (response.status === 409 && isRecord(value) && isRecord(value.error)) {
    const conflict = schemaRevisionSchema.safeParse(
      isRecord(value.error.details)
        ? value.error.details.currentRevision
        : undefined,
    )
    if (value.error.code === 'revision_conflict' && conflict.success)
      throw new SchemaRevisionConflictError(conflict.data)
  }
  if (!response.ok) throw failure(value, response.status)
  return schemaRevisionResponseSchema.parse(value).revision
}

/** A new Extraction Schema beside the project's others, whose revision 1 is `definition` with no Record Scope: the
 *  template an import starts. An optional initial name is saved with that revision. */
export function createExtractionSchema(
  projectContextId: string,
  definition: SchemaDefinition,
  name?: string,
): Promise<SchemaRevision> {
  return trackSchemaWrite(
    projectContextId,
    (async () => {
      const response = await authenticatedFetch('/api/extraction-schemas', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ projectContextId, ...writtenDefinition(definition, undefined), ...(name === undefined ? {} : { name }) }),
      })
      const value = await body(response)
      if (!response.ok) throw failure(value, response.status)
      const revision = schemaRevisionResponseSchema.parse(value).revision
      notifySchemaMutation({
        projectContextId,
        kind: 'created',
        extractionSchemaId: revision.extractionSchemaId,
        schemaRevisionId: revision.schemaRevisionId,
        revision,
        ...(name !== undefined ? { name } : {}),
      })
      return revision
    })(),
  )
}

/**
 * `sourceCoverage`: what the Schema Suggestion behind the definition read of its source, when it made one.
 * `recordScope`: the Article (`document`) or Catalog (`records`) choice; omitted, the revision declares none.
 */
export function initializeSchemaRevision(
  projectContextId: string,
  definition: SchemaDefinition,
  sourceCoverage?: SourceCoverage | null,
  signal?: AbortSignal,
  recordScope?: RecordScope,
): Promise<SchemaRevision> {
  return trackSchemaWrite(
    projectContextId,
    writeSchemaRevision(
      { projectContextId, ...writtenDefinition(definition, recordScope), sourceCoverage },
      signal,
    ).then((revision) => {
      notifySchemaMutation({
        projectContextId,
        kind: 'created',
        extractionSchemaId: revision.extractionSchemaId,
        schemaRevisionId: revision.schemaRevisionId,
        revision,
      })
      return revision
    }),
  )
}

/**
 * Without `sourceCoverage` the new revision inherits its head's declaration: an edit of the suggested schema. Without
 * `recordScope` it inherits its head's scope; given, it is a scope change.
 */
export function appendSchemaRevision(
  projectContextId: string,
  extractionSchemaId: string,
  expectedRevisionNumber: number,
  definition: SchemaDefinition,
  sourceCoverage?: SourceCoverage | null,
  signal?: AbortSignal,
  recordScope?: RecordScope,
): Promise<SchemaRevision> {
  return trackSchemaWrite(
    projectContextId,
    writeSchemaRevision(
      {
        projectContextId,
        extractionSchemaId,
        expectedRevisionNumber,
        ...writtenDefinition(definition, recordScope),
        sourceCoverage,
      },
      signal,
    ).then((revision) => {
      notifySchemaMutation({
        projectContextId,
        kind: 'revision',
        extractionSchemaId: revision.extractionSchemaId,
        schemaRevisionId: revision.schemaRevisionId,
        revision,
      })
      return revision
    }),
  )
}

/** Exactly the written definition: a caller's extra fields (a revision's own `recordScope: null` included) never
 *  reach the request, and the scope is sent only when one is chosen. */
function writtenDefinition(definition: SchemaDefinition, recordScope: RecordScope | undefined) {
  return {
    recordDescription: definition.recordDescription,
    schemaNodes: definition.schemaNodes,
    ...(recordScope ? { recordScope } : {}),
  }
}
