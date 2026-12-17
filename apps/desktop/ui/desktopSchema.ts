import { useEffect, useRef } from 'react'
import { isRecord, type RecordScope, type SavedSchemaDefinition, type SchemaDefinition } from 'extraction/schema'
import type { SchemaRevision, SchemaRevisionSummary } from '../../studio/shared/schemaRevision.contract'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract'
import {
  createSchemaEditorController,
  durableSchemaPersistence,
  type SchemaEditorController,
  type SchemaEditorPersistence,
} from '../../studio/src/currentSchemaRevision'
import type { AcknowledgedSchemaRevision } from '../../studio/src/schemaSaveCoordinator'
import { SchemaRevisionConflictError } from '../../studio/src/schemaRevisions'
import { useSchemaEditorController } from '../../studio/src/useCurrentSchemaRevision'
import { call } from './native.ts'
import { errorCodeOf, explainDesktopError, type DesktopExtractionSchemaSummary } from './session.ts'

export type DesktopInvoke = <T>(method: string, params?: object) => Promise<T>

function abortError(): Error {
  return typeof DOMException !== 'undefined'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' })
}

/**
 * Normalizes a Desktop `SchemaRevision` IPC payload into Studio's `SchemaRevision` DTO.
 * Accepts either Studio's flat `SchemaRevision` shape or a nested `{ id, definition, ... }` shape.
 */
export function normalizeSchemaRevision(raw: unknown): SchemaRevision {
  if (!isRecord(raw)) throw new Error('Invalid template revision response.')
  const def = isRecord(raw.definition) ? raw.definition : raw
  const schemaRevisionId = typeof raw.schemaRevisionId === 'string' ? raw.schemaRevisionId : String(raw.id ?? '')
  const extractionSchemaId = typeof raw.extractionSchemaId === 'string' ? raw.extractionSchemaId : schemaRevisionId
  const revisionNumber = typeof raw.revisionNumber === 'number' && raw.revisionNumber > 0 ? raw.revisionNumber : 1
  const origin = raw.origin === 'suggestion' || raw.origin === 'model-edit' ? raw.origin : 'researcher-edit'
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString()
  const stabilisedAt = typeof raw.stabilisedAt === 'string'
    ? raw.stabilisedAt
    : raw.approved === true ? createdAt : null
  const recordDescription = typeof def.recordDescription === 'string' ? def.recordDescription : ''
  const rawScope = raw.recordScope ?? def.recordScope ?? null
  const recordScope: RecordScope | null = rawScope === 'document' || rawScope === 'records' ? rawScope : null
  const schemaNodes = Array.isArray(def.schemaNodes) ? def.schemaNodes as SchemaRevision['schemaNodes'] : []
  return {
    schemaRevisionId,
    extractionSchemaId,
    revisionNumber,
    origin,
    createdAt,
    stabilisedAt,
    recordDescription,
    recordScope,
    schemaNodes,
  }
}

export function normalizeSchemaRevisionSummary(raw: unknown): SchemaRevisionSummary {
  const rev = normalizeSchemaRevision(raw)
  const summary = isRecord(raw) && typeof raw.summary === 'string' && raw.summary.trim()
    ? raw.summary.trim()
    : rev.origin === 'suggestion' ? 'Generated template' : rev.origin === 'model-edit' ? 'Chat edit' : 'Edited template'
  return {
    schemaRevisionId: rev.schemaRevisionId,
    extractionSchemaId: rev.extractionSchemaId,
    revisionNumber: rev.revisionNumber,
    origin: rev.origin,
    createdAt: rev.createdAt,
    stabilisedAt: rev.stabilisedAt,
    recordScope: rev.recordScope,
    summary,
  }
}

export async function listDesktopExtractionSchemas(
  projectId: string,
  invoke: DesktopInvoke = call,
): Promise<DesktopExtractionSchemaSummary[]> {
  return invoke<DesktopExtractionSchemaSummary[]>('listExtractionSchemas', { projectId })
}

export async function listDesktopSchemaRevisions(
  extractionSchemaId: string,
  invoke: DesktopInvoke = call,
  limit?: number,
): Promise<SchemaRevisionSummary[]> {
  const list = await invoke<unknown[]>('listSchemaRevisions', {
    extractionSchemaId,
    ...(limit != null ? { limit } : {}),
  })
  return list.map(normalizeSchemaRevisionSummary)
}

export async function getDesktopSchemaRevision(
  schemaRevisionId: string,
  invoke: DesktopInvoke = call,
): Promise<SchemaRevision> {
  return normalizeSchemaRevision(await invoke<unknown>('getSchemaRevision', { schemaRevisionId }))
}

export async function createDesktopExtractionSchema(
  params: {
    projectId: string
    name?: string
    origin?: SchemaRevision['origin']
    summary?: string
    sourceCoverage?: SourceCoverage | null
    definition: SavedSchemaDefinition
  },
  invoke: DesktopInvoke = call,
): Promise<SchemaRevision> {
  const raw = await invoke<unknown>('initializeSchemaRevision', {
    projectId: params.projectId,
    ...(params.name ? { name: params.name } : {}),
    origin: params.origin ?? 'researcher-edit',
    summary: params.summary ?? 'Initial template',
    ...(params.sourceCoverage !== undefined ? { sourceCoverage: params.sourceCoverage } : {}),
    definition: params.definition,
  })
  return normalizeSchemaRevision(raw)
}

export async function renameDesktopExtractionSchema(
  extractionSchemaId: string,
  name: string,
  invoke: DesktopInvoke = call,
): Promise<DesktopExtractionSchemaSummary> {
  return invoke<DesktopExtractionSchemaSummary>('renameExtractionSchema', { extractionSchemaId, name })
}

export async function deleteDesktopExtractionSchema(
  extractionSchemaId: string,
  invoke: DesktopInvoke = call,
): Promise<void> {
  await invoke<void>('deleteExtractionSchema', { extractionSchemaId })
}

export async function stabiliseDesktopSchemaRevision(
  schemaRevisionId: string,
  invoke: DesktopInvoke = call,
): Promise<SchemaRevision> {
  return normalizeSchemaRevision(await invoke<unknown>('stabiliseSchemaRevision', { schemaRevisionId }))
}

export type DesktopSchemaPersistenceOptions = {
  projectId: string
  initial: (AcknowledgedSchemaRevision & { sourceCoverage?: SourceCoverage | null; name?: string | null }) | null
  debounceMs?: number
  onMutated?: (revision: SchemaRevision | null) => void
  invoke?: DesktopInvoke
}

/**
 * Builds Studio's `SchemaEditorPersistence` backed exclusively by Desktop IPC
 * (`listSchemaRevisions`, `getSchemaRevision`, `initializeSchemaRevision`, `appendSchemaRevision`).
 */
export function createDesktopSchemaPersistence(
  options: DesktopSchemaPersistenceOptions,
): SchemaEditorPersistence {
  const invoke = options.invoke ?? call
  const revKey = (extractionSchemaId: string, revisionNumber: number) => `${extractionSchemaId}:${revisionNumber}`
  const revisionIdByKey = new Map<string, string>()
  const scopeByKey = new Map<string, RecordScope | null>()
  let latestId: string | null = options.initial?.schemaRevisionId ?? null
  let latestScope: RecordScope | null = options.initial?.recordScope ?? null
  let latestSchemaId: string | null = options.initial?.extractionSchemaId ?? null

  const clearCachedState = () => {
    latestSchemaId = null
    latestId = null
    latestScope = null
    revisionIdByKey.clear()
    scopeByKey.clear()
  }

  const remember = (revision: Pick<AcknowledgedSchemaRevision, 'extractionSchemaId' | 'schemaRevisionId' | 'revisionNumber' | 'recordScope'>) => {
    if (latestSchemaId !== null && latestSchemaId !== revision.extractionSchemaId) {
      revisionIdByKey.clear()
      scopeByKey.clear()
    }
    latestSchemaId = revision.extractionSchemaId
    latestId = revision.schemaRevisionId
    latestScope = revision.recordScope
    const key = revKey(revision.extractionSchemaId, revision.revisionNumber)
    revisionIdByKey.set(key, revision.schemaRevisionId)
    scopeByKey.set(key, revision.recordScope)
  }

  if (options.initial) remember(options.initial)

  async function fetchLatestHead(
    extractionSchemaId: string | null,
    signal?: AbortSignal,
  ): Promise<{ revision: SchemaRevision; name?: string | null } | null> {
    if (signal?.aborted) throw abortError()
    const targetSchemaId = extractionSchemaId ?? latestSchemaId
    const schemas = await listDesktopExtractionSchemas(options.projectId, invoke)
    if (signal?.aborted) throw abortError()
    const summary = targetSchemaId
      ? schemas.find(item => item.id === targetSchemaId)
      : schemas[0]
    if (!summary?.latestRevisionId) return null
    const revision = await getDesktopSchemaRevision(summary.latestRevisionId, invoke)
    if (signal?.aborted) throw abortError()
    remember(revision)
    return { revision, name: summary.name }
  }

  const persistence = durableSchemaPersistence({
    projectContextId: options.projectId,
    initial: options.initial,
    debounceMs: options.debounceMs,
    async initialize(definition: SchemaDefinition, signal?: AbortSignal, sourceCoverage?: SourceCoverage | null, recordScope?: RecordScope) {
      if (signal?.aborted) throw abortError()
      const savedDefinition: SavedSchemaDefinition = {
        recordDescription: definition.recordDescription,
        schemaNodes: definition.schemaNodes,
        recordScope: recordScope ?? null,
      }
      const origin: SchemaRevision['origin'] = sourceCoverage != null ? 'suggestion' : 'researcher-edit'
      const summary = origin === 'suggestion' ? 'Generated template' : 'Created template'
      try {
        const raw = await invoke<unknown>('initializeSchemaRevision', {
          projectId: options.projectId,
          ...(latestSchemaId ? { extractionSchemaId: latestSchemaId } : {}),
          origin,
          summary,
          ...(sourceCoverage !== undefined ? { sourceCoverage } : {}),
          definition: savedDefinition,
        })
        const revision = normalizeSchemaRevision(raw)
        remember(revision)
        options.onMutated?.(revision)
        return revision
      } catch (reason) {
        if (errorCodeOf(reason) === 'revision_conflict') {
          const head = await fetchLatestHead(latestSchemaId, signal)
          if (head) throw new SchemaRevisionConflictError(head.revision)
        }
        throw new Error(explainDesktopError(reason))
      }
    },
    async append(
      extractionSchemaId: string,
      expectedRevisionNumber: number,
      definition: SchemaDefinition,
      sourceCoverage?: SourceCoverage | null,
      recordScope?: RecordScope,
    ) {
      const key = revKey(extractionSchemaId, expectedRevisionNumber)
      const baseRevisionId = revisionIdByKey.get(key)
        ?? (latestSchemaId === extractionSchemaId ? latestId : null)
      if (!baseRevisionId) throw new Error('No base template revision is available.')
      const effectiveScope = recordScope !== undefined
        ? recordScope
        : (scopeByKey.get(key) ?? (latestSchemaId === extractionSchemaId ? latestScope : null) ?? null)
      const savedDefinition: SavedSchemaDefinition = {
        recordDescription: definition.recordDescription,
        schemaNodes: definition.schemaNodes,
        recordScope: effectiveScope,
      }
      const origin: SchemaRevision['origin'] = sourceCoverage !== undefined && sourceCoverage !== null
        ? 'suggestion'
        : 'researcher-edit'
      const summary = recordScope !== undefined
        ? 'Updated record scope'
        : origin === 'suggestion'
          ? 'Regenerated template'
          : 'Edited template'
      try {
        const raw = await invoke<unknown>('appendSchemaRevision', {
          projectId: options.projectId,
          extractionSchemaId,
          baseRevisionId,
          origin,
          summary,
          ...(sourceCoverage !== undefined ? { sourceCoverage } : {}),
          definition: savedDefinition,
        })
        const revision = normalizeSchemaRevision(raw)
        remember(revision)
        options.onMutated?.(revision)
        return revision
      } catch (reason) {
        if (errorCodeOf(reason) === 'revision_conflict') {
          const head = await fetchLatestHead(extractionSchemaId)
          if (head) throw new SchemaRevisionConflictError(head.revision)
        }
        throw new Error(explainDesktopError(reason))
      }
    },
    async reconcileInitialization() {
      return (await fetchLatestHead(latestSchemaId))?.revision ?? null
    },
    fetchCurrent(signal?: AbortSignal) {
      return fetchLatestHead(persistence.extractionSchemaId(), signal)
    },
    async listRevisions(extractionSchemaId: string, limit: number, signal?: AbortSignal) {
      if (signal?.aborted) throw abortError()
      const revisions = await listDesktopSchemaRevisions(extractionSchemaId, invoke, limit)
      if (signal?.aborted) throw abortError()
      for (const rev of revisions) {
        const key = revKey(rev.extractionSchemaId, rev.revisionNumber)
        revisionIdByKey.set(key, rev.schemaRevisionId)
        scopeByKey.set(key, rev.recordScope)
      }
      return revisions.slice(0, limit)
    },
    async getRevision(_extractionSchemaId: string, schemaRevisionId: string, signal?: AbortSignal) {
      if (signal?.aborted) throw abortError()
      const revision = await getDesktopSchemaRevision(schemaRevisionId, invoke)
      if (signal?.aborted) throw abortError()
      const key = revKey(revision.extractionSchemaId, revision.revisionNumber)
      revisionIdByKey.set(key, revision.schemaRevisionId)
      scopeByKey.set(key, revision.recordScope)
      return revision
    },
  })

  // Keep our local revision-id map synchronized whenever the controller adopts, reloads, or resets server state.
  const baseReconcile = persistence.reconcile?.bind(persistence)
  if (baseReconcile) {
    persistence.reconcile = (serverRevision, reconcileOptions) => {
      const outcome = baseReconcile(serverRevision, reconcileOptions)
      if (outcome === 'adopted') remember(serverRevision)
      return outcome
    }
  }
  const baseReload = persistence.reloadCurrent.bind(persistence)
  persistence.reloadCurrent = (freshRevision) => {
    const reloaded = baseReload(freshRevision)
    if (reloaded) remember(reloaded)
    return reloaded
  }
  const baseReset = persistence.reset?.bind(persistence)
  if (baseReset) {
    persistence.reset = () => {
      clearCachedState()
      baseReset()
    }
  }

  return persistence
}

export type DesktopSchemaScope = {
  projectId: string
  extractionSchemaId: string | null
  /** Permit switching to a different extractionSchemaId during server reconciliation (true only for explicit selection). */
  allowSchemaSwitch?: boolean
  initialRevision: (AcknowledgedSchemaRevision & {
    sourceCoverage?: SourceCoverage | null
    name?: string | null
  }) | null
  sourceRepresentationId?: string
  onCommitMessage?: (message: string) => void
  onMutated?: (revision: SchemaRevision | null) => void
  invoke?: DesktopInvoke
}

/**
 * Mount-scoped Desktop schema editor controller built on Studio's `useSchemaEditorController`
 * and `createSchemaEditorController`, using Desktop SQLite IPC with zero Studio HTTP calls.
 */
export function useDesktopSchemaRevision(scope: DesktopSchemaScope): SchemaEditorController {
  const sourceRepresentationIdRef = useRef(scope.sourceRepresentationId)
  useEffect(() => {
    sourceRepresentationIdRef.current = scope.sourceRepresentationId
  }, [scope.sourceRepresentationId])

  const onMutatedRef = useRef(scope.onMutated)
  useEffect(() => {
    onMutatedRef.current = scope.onMutated
  }, [scope.onMutated])

  const controller = useSchemaEditorController(() => {
    const initial = scope.initialRevision
    const persistence = createDesktopSchemaPersistence({
      projectId: scope.projectId,
      initial,
      onMutated: (rev) => onMutatedRef.current?.(rev),
      invoke: scope.invoke,
    })
    persistence.modelContext = (revision) =>
      sourceRepresentationIdRef.current
        ? {
            projectContextId: scope.projectId,
            sourceRepresentationRevisionId: sourceRepresentationIdRef.current,
            extractionSchemaId: revision.extractionSchemaId,
            schemaRevisionId: revision.schemaRevisionId,
          }
        : {
            projectContextId: scope.projectId,
            extractionSchemaId: revision.extractionSchemaId,
            schemaRevisionId: revision.schemaRevisionId,
          }
    return createSchemaEditorController(persistence, {
      initialDraft: initial
        ? { recordDescription: initial.recordDescription, schemaNodes: initial.schemaNodes }
        : null,
      initialRevisionNumber: initial?.revisionNumber,
      initialExtractableRevisionId: initial?.schemaRevisionId ?? null,
      initialSchemaName: initial?.name ?? null,
      initialSourceCoverage: initial?.sourceCoverage ?? null,
      onCommitMessage: scope.onCommitMessage,
      readRevision: (schemaRevisionId, signal) => persistence.getRevision(schemaRevisionId, signal),
    })
  })

  const prevRevisionRef = useRef(scope.initialRevision)
  const desiredRevisionRef = useRef<DesktopSchemaScope['initialRevision']>(scope.initialRevision)
  desiredRevisionRef.current = scope.initialRevision
  const deferredRevisionRef = useRef<DesktopSchemaScope['initialRevision']>(null)
  const allowSchemaSwitchRef = useRef(scope.allowSchemaSwitch ?? true)
  allowSchemaSwitchRef.current = scope.allowSchemaSwitch ?? true

  useEffect(() => {
    const prev = prevRevisionRef.current
    const next = scope.initialRevision
    const allowSwitch = scope.allowSchemaSwitch ?? true
    if (next === null) {
      deferredRevisionRef.current = null
      if (prev !== null) {
        const outcome = controller.reconcileServerState(null)
        if (outcome !== 'noop' || controller.snapshot().extractionSchemaId === null) {
          prevRevisionRef.current = null
        }
      }
      return
    }
    // If selection changed away from a previously deferred target (e.g. returned to the active schema A
    // before discarding a pending proposal), cancel the superseded deferred switch immediately.
    if (
      deferredRevisionRef.current !== null &&
      deferredRevisionRef.current.extractionSchemaId !== next.extractionSchemaId
    ) {
      deferredRevisionRef.current = null
    }
    const alreadyDeferred = deferredRevisionRef.current?.schemaRevisionId === next.schemaRevisionId
      && deferredRevisionRef.current?.extractionSchemaId === next.extractionSchemaId
    if (
      prev === null ||
      alreadyDeferred ||
      prev.extractionSchemaId !== next.extractionSchemaId ||
      prev.schemaRevisionId !== next.schemaRevisionId ||
      prev.revisionNumber !== next.revisionNumber ||
      prev.stabilisedAt !== next.stabilisedAt ||
      prev.name !== next.name
    ) {
      const outcome = controller.reconcileServerState(next, { allowSchemaSwitch: allowSwitch })
      const snap = controller.snapshot()
      // Never mark a refused/deferred template switch as observed; retry once the active editor finishes saving.
      if (allowSwitch && outcome === 'noop' && snap.extractionSchemaId !== next.extractionSchemaId) {
        deferredRevisionRef.current = next
        return
      }
      deferredRevisionRef.current = null
      prevRevisionRef.current = next
    }
  }, [controller, scope.allowSchemaSwitch, scope.initialRevision])

  useEffect(() => {
    let alive = true
    let scheduled = false
    const tryReconcileDeferred = () => {
      if (!alive) return
      const deferred = deferredRevisionRef.current
      if (!deferred || !allowSchemaSwitchRef.current) return
      const desired = desiredRevisionRef.current
      if (
        !desired
        || desired.extractionSchemaId !== deferred.extractionSchemaId
        || desired.schemaRevisionId !== deferred.schemaRevisionId
      ) {
        deferredRevisionRef.current = null
        return
      }
      const snap = controller.snapshot()
      if (
        snap.extractionSchemaId === deferred.extractionSchemaId
        || snap.editingBlockedReason !== null
        || snap.useBlockedReason !== null
        || snap.input !== null
        || snap.generating
        || snap.creatingFromRevisionId !== null
        || snap.save?.status !== 'saved'
      ) {
        return
      }
      const outcome = controller.reconcileServerState(deferred, { allowSchemaSwitch: true })
      if (outcome !== 'noop' || controller.snapshot().extractionSchemaId === deferred.extractionSchemaId) {
        deferredRevisionRef.current = null
        prevRevisionRef.current = deferred
      }
    }
    const unsubscribe = controller.subscribe(() => {
      if (!deferredRevisionRef.current || !allowSchemaSwitchRef.current || scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        tryReconcileDeferred()
      })
    })
    return () => {
      alive = false
      unsubscribe()
    }
  }, [controller])

  useEffect(() => {
    if (!scope.extractionSchemaId || scope.initialRevision !== null) return
    const abort = new AbortController()
    const targetId = scope.extractionSchemaId
    const invokeFn = scope.invoke ?? call
    void listDesktopExtractionSchemas(scope.projectId, invokeFn)
      .then(async schemas => {
        if (abort.signal.aborted) return
        const summary = schemas.find(item => item.id === targetId)
        if (!summary?.latestRevisionId) return
        const revision = await getDesktopSchemaRevision(summary.latestRevisionId, invokeFn)
        if (abort.signal.aborted) return
        controller.reconcileServerState(
          { ...revision, name: summary.name },
          { allowSchemaSwitch: true },
        )
      })
      .catch(() => {})
    return () => abort.abort()
  }, [controller, scope.projectId, scope.extractionSchemaId, scope.initialRevision, scope.invoke])

  return controller
}
