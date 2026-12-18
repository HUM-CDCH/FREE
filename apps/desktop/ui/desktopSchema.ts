import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isRecord, type RecordScope, type SavedSchemaDefinition, type SchemaDefinition } from 'extraction/schema'
import type { SchemaRevision, SchemaRevisionSummary } from '../../studio/shared/schemaRevision.contract'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract'
import {
  createSchemaEditorController,
  durableSchemaPersistence,
  type SchemaEditorController,
  type SchemaEditorPersistence,
  type SchemaEditorSnapshot,
} from '../../studio/src/currentSchemaRevision'
import type { AcknowledgedSchemaRevision } from '../../studio/src/schemaSaveCoordinator'
import { SchemaRevisionConflictError } from '../../studio/src/schemaRevisions'
import { useSchemaEditorController } from '../../studio/src/useCurrentSchemaRevision'
import { call } from './native.ts'
import { errorCodeOf, explainDesktopError, type DesktopExtractionSchemaSummary } from './session.ts'

export type DesktopInvoke = <T>(method: string, params?: object) => Promise<T>

/** Client-side cap matching Desktop backend `MAX_SCHEMA_DEFINITION_BYTES` (4 MiB UTF-8 JSON). */
export const MAX_SCHEMA_DEFINITION_BYTES = 4 * 1024 * 1024

/** Rejects oversized template definitions locally before sending over IPC so the sidecar frame limit is never hit. */
export function assertSchemaDefinitionSize(definition: SavedSchemaDefinition): void {
  const bytes = new TextEncoder().encode(JSON.stringify(definition)).byteLength
  if (bytes > MAX_SCHEMA_DEFINITION_BYTES) {
    throw new Error(explainDesktopError('schema_too_large'))
  }
}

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

async function fetchDesktopInitialRevision(
  schemaRevisionId: string,
  name: string | null,
  invoke: DesktopInvoke,
): Promise<DesktopInitialSchemaRevision> {
  const raw = await invoke<unknown>('getSchemaRevision', { schemaRevisionId })
  const revision = normalizeSchemaRevision(raw)
  const sourceCoverage = isRecord(raw) && raw.sourceCoverage !== undefined
    ? (raw.sourceCoverage as SourceCoverage | null)
    : null
  return { ...revision, sourceCoverage, name }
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
  assertSchemaDefinitionSize(params.definition)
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
      assertSchemaDefinitionSize(savedDefinition)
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
      assertSchemaDefinitionSize(savedDefinition)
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
    async getRevision(extractionSchemaId: string, schemaRevisionId: string, signal?: AbortSignal) {
      if (signal?.aborted) throw abortError()
      const revision = await getDesktopSchemaRevision(schemaRevisionId, invoke)
      if (signal?.aborted) throw abortError()
      if (revision.extractionSchemaId !== extractionSchemaId) {
        throw new Error('Template revision does not belong to the selected template.')
      }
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

export type DesktopInitialSchemaRevision = AcknowledgedSchemaRevision & {
  sourceCoverage?: SourceCoverage | null
  name?: string | null
}

export type DesktopSchemaHydrationState =
  | { status: 'idle'; targetRevisionId: null; error: null; retry: () => void }
  | { status: 'loading'; targetRevisionId: string; error: null; retry: () => void }
  | { status: 'failed'; targetRevisionId: string; error: string; retry: () => void }

export type DesktopSchemaController = SchemaEditorController & {
  hydration(): DesktopSchemaHydrationState
  retryHydration(): void
}

export type DesktopSchemaScope = {
  projectId: string
  extractionSchemaId: string | null
  /** Latest revision ID to hydrate on-demand via `getSchemaRevision` when `initialRevision` is omitted (e.g. over the state byte budget). */
  targetRevisionId?: string | null
  /** Latest revision number reported by workspace state for `targetRevisionId` so a locally saved newer revision is never masked as loading. */
  targetRevisionNumber?: number | null
  /** Display name to attach when hydrating `targetRevisionId` on-demand. */
  targetSchemaName?: string | null
  /** Optional stabilisedAt metadata from workspace state so approval refreshes re-hydrate omitted-definition revisions. */
  targetStabilisedAt?: string | null
  /** Permit switching to a different extractionSchemaId during server reconciliation (true only for explicit selection). */
  allowSchemaSwitch?: boolean
  initialRevision: DesktopInitialSchemaRevision | null
  sourceRepresentationId?: string
  onCommitMessage?: (message: string) => void
  onMutated?: (revision: SchemaRevision | null) => void
  invoke?: DesktopInvoke
}

function isBusyOnActiveSchema(snap: SchemaEditorSnapshot): boolean {
  return Boolean(
    snap.extractionSchemaId !== null && (
      snap.editingBlockedReason !== null
      || snap.useBlockedReason !== null
      || snap.input !== null
      || snap.generating
      || snap.creatingFromRevisionId !== null
      || (snap.save !== null && snap.save.status !== 'saved')
    ),
  )
}

/**
 * Mount-scoped Desktop schema editor controller built on Studio's `useSchemaEditorController`
 * and `createSchemaEditorController`, using Desktop SQLite IPC with zero Studio HTTP calls.
 */
export function useDesktopSchemaRevision(scope: DesktopSchemaScope): DesktopSchemaController {
  const sourceRepresentationIdRef = useRef(scope.sourceRepresentationId)
  useEffect(() => {
    sourceRepresentationIdRef.current = scope.sourceRepresentationId
  }, [scope.sourceRepresentationId])

  const onMutatedRef = useRef(scope.onMutated)
  useEffect(() => {
    onMutatedRef.current = scope.onMutated
  }, [scope.onMutated])

  const invokeRef = useRef<DesktopInvoke>(scope.invoke ?? call)
  invokeRef.current = scope.invoke ?? call

  const knownRevisionsBySchemaRef = useRef(new Map<string, Set<string>>())
  const recordKnownRevision = useCallback((extractionSchemaId: string | null | undefined, schemaRevisionId: string | null | undefined) => {
    if (!extractionSchemaId || !schemaRevisionId) return
    let set = knownRevisionsBySchemaRef.current.get(extractionSchemaId)
    if (!set) {
      set = new Set<string>()
      knownRevisionsBySchemaRef.current.set(extractionSchemaId, set)
    }
    set.add(schemaRevisionId)
  }, [])
  if (scope.initialRevision) {
    recordKnownRevision(scope.initialRevision.extractionSchemaId, scope.initialRevision.schemaRevisionId)
  }

  const controller = useSchemaEditorController(() => {
    const initial = scope.initialRevision
    const persistence = createDesktopSchemaPersistence({
      projectId: scope.projectId,
      initial,
      onMutated: (rev) => {
        if (rev) recordKnownRevision(rev.extractionSchemaId, rev.schemaRevisionId)
        onMutatedRef.current?.(rev)
      },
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

  const targetRevisionId = scope.targetRevisionId ?? null
  const targetRevisionNumber = scope.targetRevisionNumber ?? null
  const targetSchemaName = scope.targetSchemaName ?? null
  const targetStabilisedAt = scope.targetStabilisedAt

  const initialRevisionRef = useRef(scope.initialRevision)
  initialRevisionRef.current = scope.initialRevision
  const targetRevisionIdRef = useRef<string | null>(targetRevisionId)
  targetRevisionIdRef.current = targetRevisionId
  const targetRevisionNumberRef = useRef<number | null>(targetRevisionNumber)
  targetRevisionNumberRef.current = targetRevisionNumber
  const targetSchemaIdRef = useRef<string | null>(scope.extractionSchemaId)
  targetSchemaIdRef.current = scope.extractionSchemaId
  const targetSchemaNameRef = useRef<string | null>(targetSchemaName)
  targetSchemaNameRef.current = targetSchemaName

  const isRevisionAlreadySatisfied = useCallback(
    (
      innerSnap: SchemaEditorSnapshot,
      wantedSchemaId: string | null,
      wantedRevId: string | null,
      wantedRevNum: number | null,
    ): boolean => {
      const ack = innerSnap.save?.acknowledged
      if (!ack) return false
      recordKnownRevision(ack.extractionSchemaId, ack.schemaRevisionId)
      if (wantedRevId === null) {
        return wantedSchemaId !== null && ack.extractionSchemaId === wantedSchemaId
      }
      if (ack.schemaRevisionId === wantedRevId) return true
      if (wantedSchemaId !== null && ack.extractionSchemaId !== wantedSchemaId) return false
      // If the controller already holds a newer revision of the SAME template (e.g. `prepareUse()` just saved R2
      // while async workspace refresh still reports stale R1), never mask R2 as `'loading'` or re-fetch stale R1.
      if (knownRevisionsBySchemaRef.current.get(ack.extractionSchemaId)?.has(wantedRevId)) return true
      if (wantedRevNum != null && ack.revisionNumber >= wantedRevNum) return true
      return false
    },
    [recordKnownRevision],
  )

  const prevRevisionRef = useRef<DesktopInitialSchemaRevision | null>(scope.initialRevision)
  const desiredTargetRef = useRef<{ extractionSchemaId: string | null; schemaRevisionId: string | null }>({
    extractionSchemaId: scope.initialRevision?.extractionSchemaId ?? scope.extractionSchemaId,
    schemaRevisionId: scope.initialRevision?.schemaRevisionId ?? targetRevisionId,
  })
  desiredTargetRef.current = {
    extractionSchemaId: scope.initialRevision?.extractionSchemaId ?? scope.extractionSchemaId,
    schemaRevisionId: scope.initialRevision?.schemaRevisionId ?? targetRevisionId,
  }
  const deferredRevisionRef = useRef<DesktopInitialSchemaRevision | null>(null)
  const allowSchemaSwitchRef = useRef(scope.allowSchemaSwitch ?? true)
  allowSchemaSwitchRef.current = scope.allowSchemaSwitch ?? true

  const hydrationListenersRef = useRef(new Set<() => void>())
  const notifyHydrationListeners = useCallback(() => {
    for (const listener of hydrationListenersRef.current) listener()
  }, [])
  const hydrationStatusRef = useRef<{
    status: 'idle' | 'loading' | 'failed'
    targetKey: string | null
    error: string | null
  }>({ status: 'idle', targetKey: null, error: null })
  const [hydrationAttempt, setHydrationAttempt] = useState(0)
  const retryHydration = useCallback(() => {
    const revId = targetRevisionIdRef.current
    const schemaId = targetSchemaIdRef.current
    const key = revId !== null ? `rev:${revId}` : schemaId !== null ? `schema:${schemaId}` : null
    if (!key) return
    hydrationStatusRef.current = { status: 'loading', targetKey: key, error: null }
    notifyHydrationListeners()
    setHydrationAttempt(n => n + 1)
  }, [notifyHydrationListeners])

  const reconcileRevision = useCallback(
    (next: DesktopInitialSchemaRevision, allowSwitch: boolean) => {
      const prev = prevRevisionRef.current
      // If selection changed away from a previously deferred target (e.g. returned to the active schema A
      // before discarding a pending proposal), cancel the superseded deferred switch immediately.
      if (
        deferredRevisionRef.current !== null &&
        (deferredRevisionRef.current.extractionSchemaId !== next.extractionSchemaId
          || deferredRevisionRef.current.schemaRevisionId !== next.schemaRevisionId)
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
        recordKnownRevision(next.extractionSchemaId, next.schemaRevisionId)
      }
    },
    [controller, recordKnownRevision],
  )

  useEffect(() => {
    const prev = prevRevisionRef.current
    const next = scope.initialRevision
    const allowSwitch = scope.allowSchemaSwitch ?? true
    if (next === null) {
      // When either `targetRevisionId` or `scope.extractionSchemaId` is present (e.g. `state.schemas`
      // omitted `definition` over the byte budget, or a newly created template awaits async refresh),
      // do NOT call `reconcileServerState(null)` or falsely drop to 'empty': the hydration effect below
      // fetches the revision on-demand and reconciles it through `reconcileRevision`.
      if (targetRevisionId !== null || scope.extractionSchemaId !== null) {
        if (
          deferredRevisionRef.current !== null &&
          ((targetRevisionId !== null && deferredRevisionRef.current.schemaRevisionId !== targetRevisionId)
            || (targetRevisionId === null && deferredRevisionRef.current.extractionSchemaId !== scope.extractionSchemaId))
        ) {
          deferredRevisionRef.current = null
        }
        return
      }
      deferredRevisionRef.current = null
      if (hydrationStatusRef.current.status !== 'idle') {
        hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
        notifyHydrationListeners()
      }
      if (prev !== null) {
        const outcome = controller.reconcileServerState(null)
        if (outcome !== 'noop' || controller.snapshot().extractionSchemaId === null) {
          prevRevisionRef.current = null
        }
      }
      return
    }
    if (hydrationStatusRef.current.status !== 'idle') {
      hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
      notifyHydrationListeners()
    }
    reconcileRevision(next, allowSwitch)
  }, [controller, notifyHydrationListeners, reconcileRevision, scope.allowSchemaSwitch, scope.extractionSchemaId, scope.initialRevision, targetRevisionId])

  useEffect(() => {
    let alive = true
    let scheduled = false
    const tryReconcileDeferred = () => {
      if (!alive) return
      const deferred = deferredRevisionRef.current
      if (!deferred || !allowSchemaSwitchRef.current) return
      const desired = desiredTargetRef.current
      const schemaMatches = desired.extractionSchemaId === null
        ? desired.schemaRevisionId !== null
        : desired.extractionSchemaId === deferred.extractionSchemaId
      const revisionMatches = desired.schemaRevisionId === null
        ? desired.extractionSchemaId === deferred.extractionSchemaId
        : desired.schemaRevisionId === deferred.schemaRevisionId
      if (!schemaMatches || !revisionMatches) {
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
        hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
        notifyHydrationListeners()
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
  }, [controller, notifyHydrationListeners])

  useEffect(() => {
    if (scope.initialRevision !== null) return
    if (targetRevisionId !== null) {
      const prev = prevRevisionRef.current
      const snap = controller.snapshot()
      const alreadyHasTargetOrNewer = isRevisionAlreadySatisfied(
        snap,
        scope.extractionSchemaId,
        targetRevisionId,
        targetRevisionNumber,
      )
      const metadataMatches = prev?.schemaRevisionId === targetRevisionId
        ? (prev.name === targetSchemaName
          && (targetStabilisedAt === undefined || prev.stabilisedAt === targetStabilisedAt))
        : true
      if (alreadyHasTargetOrNewer && metadataMatches) {
        if (hydrationStatusRef.current.status !== 'idle') {
          hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
          notifyHydrationListeners()
        }
        return
      }
      const abort = new AbortController()
      const revId = targetRevisionId
      const targetKey = `rev:${revId}`
      const name = targetSchemaName
      hydrationStatusRef.current = { status: 'loading', targetKey, error: null }
      notifyHydrationListeners()
      void fetchDesktopInitialRevision(revId, name, invokeRef.current)
        .then(hydrated => {
          if (abort.signal.aborted) return
          if (desiredTargetRef.current.schemaRevisionId !== revId) return
          hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
          reconcileRevision(hydrated, allowSchemaSwitchRef.current)
          notifyHydrationListeners()
        })
        .catch(reason => {
          if (abort.signal.aborted) return
          if (desiredTargetRef.current.schemaRevisionId !== revId) return
          hydrationStatusRef.current = {
            status: 'failed',
            targetKey,
            error: explainDesktopError(reason),
          }
          notifyHydrationListeners()
        })
      return () => abort.abort()
    }
    if (!scope.extractionSchemaId) return
    const prev = prevRevisionRef.current
    const snap = controller.snapshot()
    if (
      prev?.extractionSchemaId === scope.extractionSchemaId
      && snap.save?.acknowledged.extractionSchemaId === scope.extractionSchemaId
    ) {
      if (hydrationStatusRef.current.status !== 'idle') {
        hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
        notifyHydrationListeners()
      }
      return
    }
    const abort = new AbortController()
    const targetId = scope.extractionSchemaId
    const targetKey = `schema:${targetId}`
    hydrationStatusRef.current = { status: 'loading', targetKey, error: null }
    notifyHydrationListeners()
    void listDesktopExtractionSchemas(scope.projectId, invokeRef.current)
      .then(async schemas => {
        if (abort.signal.aborted) return
        const summary = schemas.find(item => item.id === targetId)
        if (!summary?.latestRevisionId) {
          throw new Error('Could not find the selected template revision.')
        }
        const hydrated = await fetchDesktopInitialRevision(summary.latestRevisionId, summary.name, invokeRef.current)
        if (abort.signal.aborted) return
        if (desiredTargetRef.current.extractionSchemaId !== targetId) return
        hydrationStatusRef.current = { status: 'idle', targetKey: null, error: null }
        reconcileRevision(hydrated, allowSchemaSwitchRef.current)
        notifyHydrationListeners()
      })
      .catch(reason => {
        if (abort.signal.aborted) return
        if (desiredTargetRef.current.extractionSchemaId !== targetId) return
        hydrationStatusRef.current = {
          status: 'failed',
          targetKey,
          error: explainDesktopError(reason),
        }
        notifyHydrationListeners()
      })
    return () => abort.abort()
  }, [
    controller,
    hydrationAttempt,
    isRevisionAlreadySatisfied,
    notifyHydrationListeners,
    reconcileRevision,
    scope.projectId,
    scope.extractionSchemaId,
    scope.initialRevision,
    targetRevisionId,
    targetRevisionNumber,
    targetSchemaName,
    targetStabilisedAt,
  ])

  const facade = useMemo<DesktopSchemaController>(() => {
    let cachedHydration: DesktopSchemaHydrationState = {
      status: 'idle',
      targetRevisionId: null,
      error: null,
      retry: retryHydration,
    }
    let cachedSnapKey: {
      innerSnap: SchemaEditorSnapshot
      status: DesktopSchemaHydrationState['status']
      targetRevisionId: string | null
      error: string | null
      schemaId: string | null
      schemaName: string | null
      snapshot: SchemaEditorSnapshot
    } | null = null

    const computeHydration = (innerSnap: SchemaEditorSnapshot): DesktopSchemaHydrationState => {
      const wantedRevId = targetRevisionIdRef.current
      const wantedSchemaId = targetSchemaIdRef.current
      const targetKey = initialRevisionRef.current === null
        ? (wantedRevId !== null ? `rev:${wantedRevId}` : wantedSchemaId !== null ? `schema:${wantedSchemaId}` : null)
        : null
      let nextStatus: DesktopSchemaHydrationState['status'] = 'idle'
      let nextRevId: string | null = null
      let nextError: string | null = null
      if (targetKey !== null) {
        // Check acknowledged revision/schema identity (including locally saved newer revisions of the same
        // template) rather than `view === 'editing'` so neither Clear template (`reset()`) nor saving R2
        // ahead of stale state R1 re-enters `'loading'`.
        const alreadyLoaded = isRevisionAlreadySatisfied(
          innerSnap,
          wantedSchemaId,
          wantedRevId,
          targetRevisionNumberRef.current,
        )
        const busyOnOtherSchema = innerSnap.extractionSchemaId !== null
          && innerSnap.extractionSchemaId !== wantedSchemaId
          && isBusyOnActiveSchema(innerSnap)
        if (!alreadyLoaded && !busyOnOtherSchema) {
          const idForState = wantedRevId ?? wantedSchemaId!
          if (
            hydrationStatusRef.current.status === 'failed'
            && hydrationStatusRef.current.targetKey === targetKey
          ) {
            nextStatus = 'failed'
            nextRevId = idForState
            nextError = hydrationStatusRef.current.error ?? 'Could not load this template.'
          } else {
            nextStatus = 'loading'
            nextRevId = idForState
          }
        }
      }
      if (
        cachedHydration.status === nextStatus
        && cachedHydration.targetRevisionId === nextRevId
        && cachedHydration.error === nextError
        && cachedHydration.retry === retryHydration
      ) {
        return cachedHydration
      }
      cachedHydration = nextStatus === 'idle'
        ? { status: 'idle', targetRevisionId: null, error: null, retry: retryHydration }
        : nextStatus === 'loading'
          ? { status: 'loading', targetRevisionId: nextRevId!, error: null, retry: retryHydration }
          : { status: 'failed', targetRevisionId: nextRevId!, error: nextError!, retry: retryHydration }
      return cachedHydration
    }

    const hydrationBlocker = (): string | null => {
      const hyd = computeHydration(controller.snapshot())
      if (hyd.status === 'idle') return null
      return hyd.status === 'failed' ? hyd.error : 'Wait for the template to finish loading.'
    }

    const maskedSnapshot = (): SchemaEditorSnapshot => {
      const innerSnap = controller.snapshot()
      const hyd = computeHydration(innerSnap)
      if (hyd.status === 'idle') return innerSnap
      const schemaId = targetSchemaIdRef.current
      const schemaName = targetSchemaNameRef.current
      if (
        cachedSnapKey
        && cachedSnapKey.innerSnap === innerSnap
        && cachedSnapKey.status === hyd.status
        && cachedSnapKey.targetRevisionId === hyd.targetRevisionId
        && cachedSnapKey.error === hyd.error
        && cachedSnapKey.schemaId === schemaId
        && cachedSnapKey.schemaName === schemaName
      ) {
        return cachedSnapKey.snapshot
      }
      const reason = hyd.status === 'failed' ? hyd.error : 'Loading template…'
      const snapshot: SchemaEditorSnapshot = {
        ...innerSnap,
        input: null,
        useBlockedReason: reason,
        editingBlockedReason: reason,
        view: hyd.status === 'failed' ? 'failed' : 'loading',
        generating: false,
        committingGeneration: false,
        generationError: hyd.status === 'failed' ? hyd.error : null,
        cancellationError: null,
        draft: null,
        save: null,
        history: [],
        extractionSchemaId: schemaId,
        extractableSchemaRevisionId: null,
        currentRevisionNumber: undefined,
        historicalPreview: null,
        previewingRevisionId: null,
        creatingFromRevisionId: null,
        schemaName,
        sourceCoverage: null,
        recordScope: null,
      }
      cachedSnapKey = {
        innerSnap,
        status: hyd.status,
        targetRevisionId: hyd.targetRevisionId,
        error: hyd.error,
        schemaId,
        schemaName,
        snapshot,
      }
      return snapshot
    }

    return {
      inputHandle: () => (hydrationBlocker() ? null : controller.inputHandle()),
      beginInput: (kind, value, commit) => controller.beginInput(kind, value, commit),
      prepareUse: () => {
        const blocked = hydrationBlocker()
        if (blocked) return Promise.reject(new Error(blocked))
        return controller.prepareUse()
      },
      markProposal: (base) => controller.markProposal(base),
      snapshot: maskedSnapshot,
      subscribe: (listener) => {
        const unsubInner = controller.subscribe(listener)
        hydrationListenersRef.current.add(listener)
        return () => {
          unsubInner()
          hydrationListenersRef.current.delete(listener)
        }
      },
      generate: (request, options) => {
        const blocked = hydrationBlocker()
        if (blocked) return Promise.reject(new Error(blocked))
        return controller.generate(request, options)
      },
      cancelGeneration: () => controller.cancelGeneration(),
      operationScope: () => {
        const blocked = hydrationBlocker()
        if (blocked) {
          return {
            projectContextId: controller.operationScope().projectContextId,
            extractionSchemaId: targetSchemaIdRef.current,
          }
        }
        return controller.operationScope()
      },
      restoreGeneration: (template, baseSchemaRevisionId, sourceCoverage, fieldDescriptions, recordScope) =>
        hydrationBlocker()
          ? Promise.resolve(false)
          : controller.restoreGeneration(template, baseSchemaRevisionId, sourceCoverage, fieldDescriptions, recordScope),
      confirmDefinition: (definition) => {
        const blocked = hydrationBlocker()
        if (blocked) return Promise.reject(new Error(blocked))
        return controller.confirmDefinition(definition)
      },
      commit: (mutator, message) => {
        if (hydrationBlocker()) return { ok: false, reason: 'no-draft' }
        return controller.commit(mutator, message)
      },
      replaceDraft: (definition, message) => {
        if (hydrationBlocker()) return
        controller.replaceDraft(definition, message)
      },
      clearDraft: (message) => {
        if (hydrationBlocker()) return { ok: false, reason: 'no-draft' }
        return controller.clearDraft(message)
      },
      setRecordScope: (recordScope) => {
        if (hydrationBlocker()) return
        controller.setRecordScope(recordScope)
      },
      previewHistoricalRevision: (schemaRevisionId) => {
        const blocked = hydrationBlocker()
        if (blocked) return Promise.reject(new Error(blocked))
        return controller.previewHistoricalRevision(schemaRevisionId)
      },
      closeHistoricalPreview: () => controller.closeHistoricalPreview(),
      createCurrentRevisionFromHistory: (schemaRevisionId) => {
        const blocked = hydrationBlocker()
        if (blocked) return Promise.reject(new Error(blocked))
        return controller.createCurrentRevisionFromHistory(schemaRevisionId)
      },
      ...(controller.readRevision ? { readRevision: controller.readRevision } : {}),
      requestModelEdit: () => {
        const blocked = hydrationBlocker()
        if (blocked) return Promise.reject(new Error(blocked))
        return controller.requestModelEdit()
      },
      reloadCurrent: () => controller.reloadCurrent(),
      reconcileServerState: (incoming, options) => controller.reconcileServerState(incoming, options),
      waitForInFlight: () => controller.waitForInFlight(),
      sync: () => controller.sync(),
      reloadFromServer: () => controller.reloadFromServer(),
      flush: () => (hydrationBlocker() ? Promise.resolve(null) : controller.flush()),
      reset: () => controller.reset(),
      dispose: () => controller.dispose(),
      hydration: () => computeHydration(controller.snapshot()),
      retryHydration,
    }
  }, [controller, isRevisionAlreadySatisfied, retryHydration])

  return facade
}
