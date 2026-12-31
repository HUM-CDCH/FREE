import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { recordScopeSchema, schemaDefinitionSchema, type RecordScope } from 'extraction/schema'
import {
  appendSchemaRevision,
  beginPendingSchemaDisposal,
  fetchCurrentSchemaHead,
  getSchemaRevision,
  initializeSchemaRevision,
  listSchemaRevisions,
  notifySchemaMutation,
  subscribeProjectSchemaSync,
  type SchemaSyncEvent,
} from './schemaRevisions'
import type {
  ReconcilableServerRevision,
} from './schemaSaveCoordinator'
import {
  createSchemaEditorController,
  schemaEditorOptions,
  schemaHeadChanged,
  type InitialSchemaRevision,
  durableSchemaPersistence,
  type SchemaEditorController,
  type SchemaEditorPersistence,
} from './currentSchemaRevision'
import {
  consumeSessionRecovery,
  isAuthenticationRedirecting,
  registerSessionRecoveryCapture,
  removeSessionRecovery,
} from './auth/sessionRecovery'

/**
 * Mount-scoped controller: created once, disposed on unmount. Consumers that
 * need a fresh lifecycle per selection key the component carrying this hook.
 */
export function useSchemaEditorController(
  factory: () => SchemaEditorController,
  projectContextId?: string,
): SchemaEditorController {
  const [controller] = useState(factory)
  const pendingDisposal = useRef<{
    cancelled: boolean
    token: ReturnType<typeof beginPendingSchemaDisposal> | null
  } | null>(null)
  useEffect(() => {
    const scheduled = pendingDisposal.current
    if (scheduled) {
      scheduled.cancelled = true
      scheduled.token?.cancel()
      pendingDisposal.current = null
    }
    return () => {
      const token = projectContextId
        ? beginPendingSchemaDisposal(projectContextId)
        : null
      const pending = { cancelled: false, token }
      pendingDisposal.current = pending
      // StrictMode replays setup after cleanup while retaining hook state.
      // Defer disposal one microtask so that replay can claim the controller;
      // a real unmount has no later setup and therefore disposes it.
      queueMicrotask(() => {
        if (pending.cancelled) return
        pendingDisposal.current = null
        let disposePromise: Promise<unknown> | null = null
        try {
          disposePromise =
            (controller.dispose() as unknown as Promise<unknown> | null | undefined) ??
            null
        } finally {
          token?.finish(disposePromise)
        }
      })
    }
  }, [controller, projectContextId])
  return controller
}

export type DurableSchemaScope = {
  projectContextId: string
  /**
   * The open Extraction Schema, or null before the first generation — the
   * controller's first successful generate() initializes it. A reopened
   * revision carries the source declaration it was saved with.
   */
  extractionSchema: InitialSchemaRevision | null
  /**
   * Present in document workspaces so chat-driven edits resolve a full model
   * context (including the source representation). Omitted scopes resolve a
   * schema-only context.
   */
  sourceRepresentationId?: string
  onCommitMessage?: (message: string) => void
  /** Optional custom persistence layer (e.g. Desktop IPC) replacing Studio's HTTP schema revision endpoints. */
  createPersistence?: () => SchemaEditorPersistence
  /** Optional schema sync subscription replacing `subscribeProjectSchemaSync`. */
  subscribeSchemaSync?: (
    projectContextId: string,
    listener: (event: SchemaSyncEvent) => void,
  ) => () => void
  /** Skip browser sessionStorage draft recovery when the host owns persistence directly. */
  disableSessionRecovery?: boolean
}

export function useDurableCurrentSchemaRevision(
  scope: DurableSchemaScope,
): SchemaEditorController {
  const recoveryResourceId = `${scope.projectContextId}/${
    scope.extractionSchema?.extractionSchemaId ?? 'new'
  }/${scope.sourceRepresentationId ?? 'schema-only'}`
  const sourceRepresentationIdRef = useRef(scope.sourceRepresentationId)
  // A recovered Article/Catalog choice, applied once mounted: choosing a scope starts a save, never during render.
  const recoveredRecordScope = useRef<RecordScope | null>(null)
  useEffect(() => {
    sourceRepresentationIdRef.current = scope.sourceRepresentationId
  }, [scope.sourceRepresentationId])
  const controller = useSchemaEditorController(() => {
    const initial = scope.extractionSchema
    const validateRecoveredDraft = (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const candidate = value as Record<string, unknown>
      if (
        candidate.extractionSchemaId !==
          (initial?.extractionSchemaId ?? null) ||
        candidate.acknowledgedRevisionNumber !==
          (initial?.revisionNumber ?? null)
      )
        return null
      const parsed = schemaDefinitionSchema.safeParse(candidate.draft)
      if (!parsed.success) return null
      // Captures before the scope was recorded carry none: they keep the acknowledged revision's.
      const recordScope = recordScopeSchema.safeParse(candidate.recordScope)
      return { draft: parsed.data, recordScope: recordScope.success ? recordScope.data : null }
    }
    const recovered = scope.disableSessionRecovery
      ? null
      : (consumeSessionRecovery(
          'schema-draft',
          recoveryResourceId,
          validateRecoveredDraft,
        ) ??
        (initial
          ? consumeSessionRecovery(
              'schema-draft',
              `${scope.projectContextId}/new/${
                scope.sourceRepresentationId ?? 'schema-only'
              }`,
              validateRecoveredDraft,
            )
          : null))
    const persistence: SchemaEditorPersistence = scope.createPersistence
      ? scope.createPersistence()
      : (() => {
          const built = durableSchemaPersistence({
            sourceRepresentationId: () => sourceRepresentationIdRef.current,
            projectContextId: scope.projectContextId,
            initial,
            append: (extractionSchemaId, expectedRevisionNumber, definition, sourceCoverage, recordScope) =>
              appendSchemaRevision(
                scope.projectContextId,
                extractionSchemaId,
                expectedRevisionNumber,
                definition,
                sourceCoverage,
                undefined,
                recordScope,
              ),
            initialize: (definition, signal, sourceCoverage, recordScope) =>
              initializeSchemaRevision(scope.projectContextId, definition, sourceCoverage, signal, recordScope),
            reconcileInitialization: async () =>
              (await fetchCurrentSchemaHead(scope.projectContextId))?.revision ?? null,
            fetchCurrent: (signal) =>
              fetchCurrentSchemaHead(
                scope.projectContextId,
                built.extractionSchemaId(),
                signal,
              ),
            listRevisions: (extractionSchemaId, limit, signal, before) =>
              listSchemaRevisions(scope.projectContextId, extractionSchemaId, limit, signal, before),
            getRevision: (extractionSchemaId, schemaRevisionId, signal) =>
              getSchemaRevision(scope.projectContextId, extractionSchemaId, schemaRevisionId, signal),
          })
          return built
        })()
    const created = createSchemaEditorController(persistence, {
      ...schemaEditorOptions(persistence, initial, scope.onCommitMessage),
      onServerHeadApplied: (head, previousSchemaId) => {
        if (head === null) {
          if (previousSchemaId !== null) {
            notifySchemaMutation({
              projectContextId: scope.projectContextId,
              kind: 'deleted',
              extractionSchemaId: previousSchemaId,
            })
          }
          return
        }
        notifySchemaMutation({
          projectContextId: scope.projectContextId,
          kind: 'revision',
          extractionSchemaId: head.revision.extractionSchemaId,
          schemaRevisionId: head.revision.schemaRevisionId,
          revision: head.revision,
          ...(head.name !== undefined && head.name !== null
            ? { name: head.name }
            : {}),
        })
      },
    })
    if (recovered) {
      created.replaceDraft(recovered.draft, 'Recovered unsaved draft')
      recoveredRecordScope.current = recovered.recordScope
    }
    return created
  }, scope.projectContextId)

  // A route can change while a field editor, proposal or autosave still owns
  // the previous template. Keep the requested head pending until it is safe
  // to adopt. Replacing the request cancels any retry for the old destination.
  const prevExtractionSchemaRef = useRef(scope.extractionSchema)
  const editorTemplateId = useSyncExternalStore(controller.subscribe, () => controller.snapshot().extractionSchemaId)
  const canSwitch = useSyncExternalStore(controller.subscribe, () => {
    const snap = controller.snapshot()
    return !snap.useBlockedReason && (!snap.save || snap.save.status === 'saved')
  })
  useEffect(() => {
    const prev = prevExtractionSchemaRef.current
    const next = scope.extractionSchema
    if (next === null) {
      if (prev !== null) controller.reconcileServerState(null)
      prevExtractionSchemaRef.current = null
      return
    }
    if (!schemaHeadChanged(prev, next)) return
    const switching = editorTemplateId !== next.extractionSchemaId
    if (switching && !canSwitch) return
    let cancelled = false
    const adopt = () => {
      if (cancelled) return
      const outcome = controller.reconcileServerState(next, { allowSchemaSwitch: true })
      if (outcome !== 'noop' || controller.snapshot().extractionSchemaId === next.extractionSchemaId)
        prevExtractionSchemaRef.current = next
    }
    const saving = switching && controller.waitForInFlight()
    if (saving) void saving.then(adopt, () => {})
    else adopt()
    return () => { cancelled = true }
  }, [controller, scope.extractionSchema, canSwitch, editorTemplateId])

  useEffect(() => {
    let active = true
    const handleSyncEvent = async (event: SchemaSyncEvent) => {
      await controller.waitForInFlight()
      if (!active) return
      const openSchemaId = controller.snapshot().extractionSchemaId
      if (event.kind === 'revision' && event.revision) {
        const eventSchemaId =
          event.extractionSchemaId ?? event.revision.extractionSchemaId
        if (openSchemaId !== null && eventSchemaId !== openSchemaId) {
          return
        }
        const ack = controller.snapshot().save?.acknowledged
        if (
          ack?.schemaRevisionId === event.revision.schemaRevisionId &&
          (ack.stabilisedAt ?? null) === (event.revision.stabilisedAt ?? null)
        ) {
          return
        }
        controller.reconcileServerState(event.revision)
        return
      }
      if (event.kind === 'created') {
        const eventSchemaId =
          event.extractionSchemaId ?? event.revision?.extractionSchemaId
        if (
          openSchemaId !== null &&
          eventSchemaId !== undefined &&
          eventSchemaId !== openSchemaId
        ) {
          return
        }
        if (event.revision) {
          const incoming: ReconcilableServerRevision & { name?: string | null } =
            event.name !== undefined
              ? { ...event.revision, name: event.name }
              : event.revision
          const ack = controller.snapshot().save?.acknowledged
          if (
            ack?.schemaRevisionId === incoming.schemaRevisionId &&
            (ack.stabilisedAt ?? null) === (incoming.stabilisedAt ?? null) &&
            (incoming.name === undefined ||
              controller.snapshot().schemaName === incoming.name)
          ) {
            return
          }
          controller.reconcileServerState(incoming)
          return
        }
      }
      if (event.kind === 'stabilised') {
        if (
          openSchemaId !== null &&
          event.extractionSchemaId !== undefined &&
          event.extractionSchemaId !== openSchemaId
        ) {
          return
        }
        if (event.schemaRevisionId) {
          const ack = controller.snapshot().save?.acknowledged
          if (
            ack?.schemaRevisionId === event.schemaRevisionId &&
            ack.stabilisedAt !== null &&
            ack.stabilisedAt !== undefined
          ) {
            return
          }
        }
      }
      if (event.kind === 'deleted' && event.extractionSchemaId) {
        if (openSchemaId === event.extractionSchemaId) {
          controller.reconcileServerState(null)
        }
        return
      }
      await controller.sync()
    }
    const subscribe = scope.subscribeSchemaSync ?? subscribeProjectSchemaSync
    const unsubscribe = subscribe(
      scope.projectContextId,
      (event) => {
        void handleSyncEvent(event).catch(() => {})
      },
    )
    return () => {
      active = false
      unsubscribe()
    }
  }, [controller, scope.projectContextId, scope.subscribeSchemaSync])

  // An unsaved Article/Catalog choice comes back with its draft. A scope change saves at once and carries the
  // recovered draft, so both land in one revision.
  useEffect(() => {
    const recordScope = recoveredRecordScope.current
    recoveredRecordScope.current = null
    if (recordScope !== null) controller.setRecordScope(recordScope)
  }, [controller])

  // Never save A's outstanding draft under B while a switch is deferred.
  const recoveryKey = useRef(recoveryResourceId)
  const requestedTemplateId = scope.extractionSchema?.extractionSchemaId ?? null
  useEffect(() => {
    if (scope.disableSessionRecovery) return
    if (editorTemplateId === requestedTemplateId) recoveryKey.current = recoveryResourceId
    const key = recoveryKey.current
    const unregister = registerSessionRecoveryCapture(
      'schema-draft',
      key,
      () => {
        const save = controller.snapshot().save
        if (!save || save.status === 'saved') return null
        return {
          extractionSchemaId: save.acknowledged.extractionSchemaId,
          acknowledgedRevisionNumber: save.acknowledged.revisionNumber,
          draft: save.draft,
          recordScope: save.recordScope,
        }
      },
    )
    const removeWhenSaved = () => {
      if (controller.snapshot().save?.status === 'saved')
        removeSessionRecovery('schema-draft', key)
    }
    const unsubscribe = controller.subscribe(removeWhenSaved)
    removeWhenSaved()
    return () => {
      unsubscribe()
      unregister()
    }
  }, [controller, recoveryResourceId, scope.disableSessionRecovery, editorTemplateId, requestedTemplateId])

  // Warn before leaving with an unsaved durable draft, wherever the editor is.
  useEffect(() => {
    let detach: (() => void) | null = null
    const sync = () => {
      const save = controller.snapshot().save
      const shouldWarn = controller.snapshot().input !== null || (save !== null && save.status !== 'saved')
      if (shouldWarn && detach === null) {
        const warn = (event: BeforeUnloadEvent) => {
          if (!isAuthenticationRedirecting()) event.preventDefault()
        }
        window.addEventListener('beforeunload', warn)
        detach = () => window.removeEventListener('beforeunload', warn)
      } else if (!shouldWarn && detach !== null) {
        detach()
        detach = null
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      detach?.()
    }
  }, [controller])

  return controller
}
