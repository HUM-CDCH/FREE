import { BATCH_EXTRACTION_SELECTION_LIMIT } from 'extraction/batch'
import type { BatchSchemaSuggestion } from '../../studio/shared/batchSchemaSuggestion.contract'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { createExportFilename } from 'extraction-result-export'
import type { BatchCompareProjectionsResponse } from '../../studio/shared/batchCompare.contract'
import type { BatchExtractionEstimateResponse } from '../../studio/shared/batchExtraction.contract'
import type { ModelConfig } from '../../studio/shared/modelConfig.contract'
import type { SchemaRevision } from '../../studio/shared/schemaRevision.contract'
import type {
  BatchActionConfirmation,
  BatchApi,
  BatchExtractionRecipients,
  ExtractionSchemaListItem,
  OpenBatchExtractionResponse,
  ProjectExtractionsResponse,
} from '../../studio/src/batchApi'
import type { DurableApi } from '../../studio/src/durableApi'
import type { ProviderConfigApi } from '../../studio/src/providerConfigApi'
import type { SchemaChatTransport } from '../../studio/src/useSchemaChat'
import type { Target } from '../src/connections.ts'
import { bytesToBase64, desktopSchemaChatTransport, makeAbortError } from './desktopChat.ts'
import type { DesktopProviderConfigApi } from './desktopProviderConfigApi.ts'
import {
  createDesktopSchemaPersistence,
  getDesktopSchemaRevision,
  listDesktopExtractionSchemas,
  type DesktopInvoke,
} from './desktopSchema.ts'
import { call } from './native.ts'
import {
  assignedReasoningTarget,
  assignedTarget,
  destination,
  errorCodeOf,
  explainDesktopError,
  extractionDestinationsLabel,
  extractionModelBinding,
  extractDestinations,
  formatConnectionIdentity,
  reasoningDestination,
  sameTarget,
  type DesktopExtractionSchemaSummary,
  type DesktopWorkspaceState,
} from './session.ts'

/**
 * The chat confirms the selection and pins both model roles before flushing the editor.
 * Use the same admission and replay checks as Runs & exports. Session and CLI pins
 * accompany this one request, including when a repeated selection reopens a batch.
 */
export async function openChatBatch(
  input: {
    projectId: string
    schemaRevisionId: string
    strategy: 'ARTICLE' | 'CATALOG'
    trial: boolean
    sourceRevisionIds: readonly string[]
    sources: ReadonlyArray<{ id: string; documentId: string }>
    target: Target
    reasoningTarget?: Target
    extractToken?: string
  },
  invoke: DesktopInvoke = call,
) {
  const { sources, sourceRevisionIds, ...request } = input
  const byRevision = new Map(sources.map(source => [source.id, source.documentId]))
  const sourceDocumentIds = sourceRevisionIds.map(id => {
    const documentId = byRevision.get(id)
    if (!documentId) throw Error('stale_source')
    return documentId
  })
  const opened = await invoke<OpenBatchExtractionResponse>('openBatchExtraction', {
    ...request, sourceDocumentIds, expectedSourceRevisionIds: [...sourceRevisionIds],
  })
  // The stored member order can differ from the order selected in chat.
  const byDocument = new Map(opened.batchExtraction.members.map(member => [member.sourceDocumentId, member.extractionId]))
  const jobIds = sourceDocumentIds.map(id => {
    const jobId = byDocument.get(id)
    if (!jobId) throw Error('invalid_batch_selection')
    return jobId
  })
  return { ...opened, jobIds }
}

export type BatchActionConfirmResult =
  | boolean
  | {
      confirmed: boolean
      target?: Target
      reasoningTarget?: Target | null
    }

export type DesktopBatchApiOptions = {
  getWorkspace?: () => DesktopWorkspaceState | undefined
  onMutate?: () => void
  confirmBatchAction?: (action: BatchActionConfirmation) => Promise<BatchActionConfirmResult>
  getDurableApi?: () => DurableApi | undefined
  providerConfigApi?: Pick<ProviderConfigApi, 'load' | 'subscribeSaved'> & Partial<Pick<DesktopProviderConfigApi, 'getCachedModelConfig'>>
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError()
}

function toDesktopBatchError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason
    if (typeof (reason as { code?: unknown }).code === 'string' && (reason as { code?: string }).code) {
      return reason
    }
  }
  const code = errorCodeOf(reason)
  return Object.assign(new Error(explainDesktopError(reason)), { code })
}

/**
 * Builds Studio's `ModelConfig` shape for Desktop's local extraction defaults so
 * `BatchPreparation` and `BatchExtractionsPanel` submit valid `ExtractionMethodIntent`
 * payloads without ever fetching Web `/api/model-config`.
 */
export function buildDesktopSavedMethodConfig(workspace?: DesktopWorkspaceState): ModelConfig {
  const { fields, reasoning } = workspace
    ? extractDestinations(workspace)
    : { fields: undefined, reasoning: undefined }
  return {
    connections: [],
    routes: { schemaSuggestion: null, interaction: null },
    extractionModels: fields
      ? { fields: fields.id, reasoning: (reasoning ?? fields).id }
      : {},
    ingestionModels: {},
    extractionSettings: workspace?.extractionSettings ?? {
      article: REFERENCE_ARTICLE,
      catalog: { unified: {} },
    },
  }
}

export function mapDesktopExtractionSchemaToListItem(
  summary: DesktopExtractionSchemaSummary,
): ExtractionSchemaListItem {
  return {
    extractionSchemaId: summary.id,
    name: summary.name,
    createdAt: summary.createdAt,
    currentRevision:
      summary.latestRevisionId !== null && summary.latestRevisionNumber !== null
        ? {
            schemaRevisionId: summary.latestRevisionId,
            revisionNumber: summary.latestRevisionNumber,
            origin: summary.latestOrigin ?? 'researcher-edit',
            createdAt: summary.latestCreatedAt ?? summary.createdAt,
          }
        : null,
  }
}

export function desktopBatchRecipients(ws: DesktopWorkspaceState | undefined): BatchExtractionRecipients {
  const ready = ws && destination(ws, 'extract') && reasoningDestination(ws)
  return {
    binding: ws ? extractionModelBinding(ws) : '',
    label: ws ? extractionDestinationsLabel(ws) : 'Extraction models unavailable',
    unavailableReason: ready ? null : 'Check the field and reasoning models in Configure models before running.',
  }
}

function batchChatRecipients(ws: DesktopWorkspaceState | undefined) {
  const recipient = (role: 'chat' | 'schema') => {
    const target = ws && destination(ws, role)
    if (!target || !ws) return null
    return {
      label: `${formatConnectionIdentity(target.id, ws.connectionRecords)} · ${target.model} (${target.provider})`,
      binding: [target.id, target.provider, target.baseUrl, target.credential, target.model, ws.credentialGenerations?.[target.id]],
    }
  }
  const assistant = recipient('chat')
  const template = recipient('schema')
  return {
    assistant: assistant?.label ?? null,
    template: template?.label ?? null,
    binding: JSON.stringify([assistant?.binding ?? null, template?.binding ?? null]),
  }
}

function createBatchPreparationChatTransport(
  invoke: DesktopInvoke,
  expectedModels: string,
  getWorkspace?: () => DesktopWorkspaceState | undefined,
): SchemaChatTransport {
  const getTargets = () => {
    const ws = getWorkspace?.()
    if (!ws) {
      return {
        chat: null as Target | null,
        schema: null as Target | null,
        extract: null as Target | null,
        reasoning: null as Target | null,
      }
    }
    return {
      chat: assignedTarget(ws, 'chat'),
      schema: assignedTarget(ws, 'schema'),
      extract: assignedTarget(ws, 'extract'),
      reasoning: assignedReasoningTarget(ws),
    }
  }
  const base = desktopSchemaChatTransport({
    projectId: '',
    getCurrentSchema: () => null,
    hasExtraction: () => false,
    getChatTarget: () => getTargets().chat,
    getSchemaTarget: () => getTargets().schema,
    getExtractTarget: () => getTargets().extract,
    getReasoningTarget: () => getTargets().reasoning,
    getCredentialGenerations: () => getWorkspace?.()?.credentialGenerations,
    invoke,
  })
  return {
    ...base,
    disableRecovery: true,
    // Snapshot synchronously at Send, before autosave. A stale display never falls back to live targets.
    captureTargets: () => batchChatRecipients(getWorkspace?.()).binding === expectedModels ? base.captureTargets!() : null,
    async chat(context, message, signal, operationId, history, offer, capturedTargets) {
      if (!capturedTargets) throw toDesktopBatchError('connection_changed')
      return base.chat(context, message, signal, operationId, history, offer, capturedTargets)
    },
    async edit(context, instruction, signal, operationId, history, offer, direct, where, editToken, capturedTargets) {
      if (!capturedTargets) throw toDesktopBatchError('connection_changed')
      let currentSchema: SchemaRevision | null = null
      if (context.schemaRevisionId) {
        currentSchema = await getDesktopSchemaRevision(context.schemaRevisionId, invoke)
      }
      if (!currentSchema) {
        throw new Error('No template is open to edit.')
      }
      const bound = desktopSchemaChatTransport({
        projectId: context.projectContextId,
        getCurrentSchema: () => ({
          recordDescription: currentSchema!.recordDescription,
          recordScope: currentSchema!.recordScope,
          schemaNodes: currentSchema!.schemaNodes,
        }),
        hasExtraction: () => false,
        getChatTarget: () => getTargets().chat,
        getSchemaTarget: () => getTargets().schema,
        getExtractTarget: () => getTargets().extract,
        getReasoningTarget: () => getTargets().reasoning,
        getCredentialGenerations: () => getWorkspace?.()?.credentialGenerations,
        invoke,
      })
      return bound.edit(
        context,
        instruction,
        signal,
        operationId,
        history,
        offer,
        direct,
        where,
        editToken,
        capturedTargets,
      )
    },
  }
}

function batchOpenActionKey(input: {
  kind: 'open' | 'rerun'
  projectContextId: string
  schemaRevisionId: string
  strategy: string
  sourceDocumentIds: readonly string[]
}): string {
  return JSON.stringify([
    input.kind,
    input.projectContextId,
    input.schemaRevisionId,
    input.strategy,
    [...input.sourceDocumentIds],
  ])
}

function sameOptionalTarget(first: Target | null | undefined, second: Target | null | undefined): boolean {
  if (!first && !second) return true
  if (!first || !second) return false
  return sameTarget(first, second)
}

/**
 * Implements Studio's `BatchApi` over Desktop's SQLite sidecar and Rust shell IPCs.
 * Zero Studio HTTP calls; all exports save through native OS save dialogs.
 */
export function createDesktopBatchApi(
  invoke: DesktopInvoke = call,
  options?: DesktopBatchApiOptions,
): BatchApi {
  const notifyMutated = () => {
    options?.onMutate?.()
  }
  async function suggestionRpc<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    checkAborted(signal)
    try {
      const result = await invoke<T>(method, params)
      checkAborted(signal)
      return result
    } catch (reason) {
      if (signal?.aborted) throw makeAbortError()
      throw toDesktopBatchError(reason)
    }
  }

  const listSchemaSuggestions = (projectId: string, signal?: AbortSignal, documentsOnly = false) =>
    suggestionRpc<BatchSchemaSuggestion[]>('listSchemaSuggestions', { projectId, ...(documentsOnly && { documentsOnly }) }, signal)

  async function requestSuggestion(
    projectId: string,
    request: { sourceDocumentIds: readonly string[] } | { batchSchemaSuggestionId: string; expectedAttempt: number },
    expectedModels: string,
    signal?: AbortSignal,
  ): Promise<BatchSchemaSuggestion> {
    checkAborted(signal)
    const ws = options?.getWorkspace?.()
    if (!ws || ws.projectId !== projectId) throw toDesktopBatchError('invalid_batch_selection')
    if (batchChatRecipients(ws).binding !== expectedModels) throw toDesktopBatchError('connection_changed')
    const live = destination(ws, 'schema')
    if (!live) throw toDesktopBatchError('connection_missing')
    // Snapshot the route and only its credential generation before even an asynchronous retry lookup.
    const target = { ...live }
    const generation = ws.credentialGenerations?.[target.id]
    if (generation === undefined || !Number.isSafeInteger(generation) || generation < 0)
      throw toDesktopBatchError('connection_changed')
    const byDocument = new Map(ws.sources.map(source => [source.documentId, source.id]))
    const retry = 'expectedAttempt' in request
    let pins: BatchSchemaSuggestion['sources']
    if (retry) {
      const previous = (await listSchemaSuggestions(projectId, signal, true))
        .find(item => item.batchSchemaSuggestionId === request.batchSchemaSuggestionId)
      if (!previous || previous.projectContextId !== projectId || previous.sourceKind !== 'DOCUMENTS' ||
          previous.attempt !== request.expectedAttempt) throw toDesktopBatchError('control_conflict')
      pins = previous.sources
    } else {
      pins = request.sourceDocumentIds.map(sourceDocumentId => ({
        sourceDocumentId,
        sourceRepresentationRevisionId: byDocument.get(sourceDocumentId) ?? '',
      }))
    }
    if (!pins.length || pins.length > BATCH_EXTRACTION_SELECTION_LIMIT ||
        new Set(pins.map(pin => pin.sourceDocumentId)).size !== pins.length)
      throw toDesktopBatchError('invalid_batch_selection')
    checkAborted(signal)
    const current = options?.getWorkspace?.()
    if (!current || current.projectId !== projectId) throw toDesktopBatchError('stale_source')
    const assigned = destination(current, 'schema')
    if (!sameTarget(assigned, target) || assigned?.baseUrl !== target.baseUrl ||
        current.credentialGenerations?.[target.id] !== generation) throw toDesktopBatchError('connection_changed')
    const sourceRevisionIds = pins.map(({ sourceDocumentId, sourceRepresentationRevisionId }) => {
      const original = byDocument.get(sourceDocumentId)
      if (!original || !sourceRepresentationRevisionId) throw toDesktopBatchError('invalid_batch_selection')
      if (!current.sources.some(source => source.documentId === sourceDocumentId && source.id === original))
        throw toDesktopBatchError('stale_source')
      return sourceRepresentationRevisionId
    })
    const expected = { projectId, expectedTarget: target, expectedCredentialGenerations: { [target.id]: generation } }
    return retry
      ? suggestionRpc('retrySchemaSuggestion', { ...expected, ...request, expectedSourceRevisionIds: sourceRevisionIds }, signal)
      : suggestionRpc('createSchemaSuggestion', { ...expected, sourceRevisionIds }, signal)
  }

  let pendingConfirmedOpen: {
    actionKey: string
    binding: string
    target: Target
    reasoningTarget: Target | null
  } | null = null

  return {
    async listProjectExtractions(projectContextId, signal) {
      checkAborted(signal)
      try {
        const result = await invoke<ProjectExtractionsResponse>('listProjectExtractions', {
          projectId: projectContextId,
        })
        checkAborted(signal)
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async readBatchHistory(projectContextId, request, signal) {
      checkAborted(signal)
      try {
        const result = await invoke<ProjectExtractionsResponse['batchExtractions']>('listProjectExtractions', {
          projectId: projectContextId, ...request,
        })
        checkAborted(signal)
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async openBatchExtraction(request, signal) {
      checkAborted(signal)
      try {
        const expectedKey = batchOpenActionKey({
          kind: request.force ? 'rerun' : 'open',
          projectContextId: request.projectContextId,
          schemaRevisionId: request.schemaRevisionId,
          strategy: request.strategy,
          sourceDocumentIds: request.sourceDocumentIds,
        })
        const confirmed = pendingConfirmedOpen
        pendingConfirmedOpen = null

        const workspace = options?.getWorkspace?.()
        if (confirmed && (!workspace || extractionModelBinding(workspace) !== confirmed.binding))
          throw toDesktopBatchError('connection_changed')
        const live = workspace
          ? extractDestinations(workspace)
          : { fields: undefined, reasoning: undefined }

        let target: Target | undefined
        let reasoningTarget: Target | undefined
        if (options?.confirmBatchAction) {
          if (!confirmed || confirmed.actionKey !== expectedKey) {
            throw toDesktopBatchError('connection_changed')
          }
          // A workspace refresh must never redirect an action already in progress.
          if (workspace) {
            const liveReasoning = live.reasoning && (!live.fields || !sameTarget(live.fields, live.reasoning))
              ? live.reasoning
              : null
            if (
              !live.fields ||
              !sameTarget(live.fields, confirmed.target) ||
              !sameOptionalTarget(liveReasoning, confirmed.reasoningTarget)
            ) {
              throw toDesktopBatchError('connection_changed')
            }
          }
          // Always submit the exact confirmed descriptors so backend also rejects any unseen drift.
          target = confirmed.target
          reasoningTarget = confirmed.reasoningTarget ?? undefined
        } else {
          target = live.fields
          reasoningTarget = live.reasoning
        }
        if (!target) throw toDesktopBatchError('connection_missing')
        if (workspace && !reasoningDestination(workspace)) throw toDesktopBatchError('connection_missing')
        const generations = workspace?.credentialGenerations
        const expectedCredentialGenerations: Record<string, number> = {}
        if (generations) {
          for (const recipient of [target, reasoningTarget]) {
            if (!recipient) continue
            const generation = generations[recipient.id]
            if (generation === undefined) throw toDesktopBatchError('connection_changed')
            expectedCredentialGenerations[recipient.id] = generation
          }
        }
        const opened = await invoke<OpenBatchExtractionResponse>('openBatchExtraction', {
          projectId: request.projectContextId,
          schemaRevisionId: request.schemaRevisionId,
          strategy: request.strategy,
          sourceDocumentIds: [...request.sourceDocumentIds],
          ...(request.force !== undefined ? { force: request.force } : {}),
          method: request.method,
          ...(generations ? { expectedCredentialGenerations } : {}),
          target,
          ...(reasoningTarget ? { reasoningTarget } : {}),
        })
        checkAborted(signal)
        notifyMutated()
        return opened
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async estimateBatchExtraction(request, signal) {
      checkAborted(signal)
      try {
        const result = await invoke<BatchExtractionEstimateResponse>('estimateBatchExtraction', {
          projectId: request.projectContextId,
          schemaRevisionId: request.schemaRevisionId,
          sourceDocumentIds: [...request.sourceDocumentIds],
          ...(request.strategy !== undefined ? { strategy: request.strategy } : {}),
          ...(request.force !== undefined ? { force: request.force } : {}),
        })
        checkAborted(signal)
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async compareBatchExtractions(params, signal) {
      checkAborted(signal)
      try {
        const result = await invoke<BatchCompareProjectionsResponse>('compareBatchExtractions', {
          projectId: params.projectContextId,
          baselineBatchId: params.baselineBatchId,
          targetBatchId: params.targetBatchId,
        })
        checkAborted(signal)
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async listExtractionSchemas(projectContextId, _limit, signal) {
      checkAborted(signal)
      try {
        const summaries = await listDesktopExtractionSchemas(projectContextId, invoke)
        checkAborted(signal)
        return summaries.map(mapDesktopExtractionSchemaToListItem)
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async readSavedMethod(signal) {
      checkAborted(signal)
      const cached = options?.providerConfigApi?.getCachedModelConfig?.()
      if (cached) return { config: cached }
      if (options?.providerConfigApi) {
        try {
          const loaded = await options.providerConfigApi.load(signal)
          checkAborted(signal)
          return { config: loaded.config }
        } catch (reason) {
          if (signal?.aborted) throw makeAbortError()
        }
      }
      return { config: buildDesktopSavedMethodConfig(options?.getWorkspace?.()) }
    },

    subscribeSavedMethod(listener) {
      return options?.providerConfigApi?.subscribeSaved?.(listener) ?? (() => {})
    },

    listSchemaSuggestions,

    getChatRecipients: () => batchChatRecipients(options?.getWorkspace?.()),
    getExtractionRecipients: () => desktopBatchRecipients(options?.getWorkspace?.()),

    createSchemaSuggestion(projectId, sourceDocumentIds, expectedModels, signal) {
      return requestSuggestion(projectId, { sourceDocumentIds }, expectedModels, signal)
    },

    async applySchemaSuggestion(projectId, batchSchemaSuggestionId, signal) {
      const saved = await suggestionRpc<BatchSchemaSuggestion>('applySchemaSuggestion', { projectId, batchSchemaSuggestionId }, signal)
      notifyMutated()
      return saved
    },

    stopSchemaSuggestion(projectId, batchSchemaSuggestionId, signal) {
      return suggestionRpc<BatchSchemaSuggestion>('stopSchemaSuggestion', { projectId, batchSchemaSuggestionId }, signal)
    },

    retrySchemaSuggestion(projectId, batchSchemaSuggestionId, expectedAttempt, expectedModels, signal) {
      return requestSuggestion(projectId, { batchSchemaSuggestionId, expectedAttempt }, expectedModels, signal)
    },

    async exportBatch(batch, members, format, choices, signal, durableApi) {
      checkAborted(signal)
      try {
        const filename = createExportFilename(batch.name, format, 'batch-extraction-results').slice(0, 255)
        if (batch.batchExtractionId) {
          const workspace = options?.getWorkspace?.()
          const saved = await invoke<boolean>('exportBatch', {
            batchExtractionId: batch.batchExtractionId,
            ...(workspace?.projectId ? { projectId: workspace.projectId } : {}),
            format,
            filename,
            ...(choices !== undefined ? { choices } : {}),
            ...(members.length > 0
              ? {
                  members: members.map(member => ({
                    extractionId: member.extractionId,
                    ...(member.review
                      ? {
                          snapshotVersion: member.review.snapshotVersion,
                          feedbackVersion: member.review.feedbackVersion,
                        }
                      : {}),
                  })),
                }
              : {}),
          })
          checkAborted(signal)
          return saved ? true : 'cancelled'
        }

        // Project-wide reviewed export (spans multiple batches, batchExtractionId === ''):
        // build the workbook/CSV/JSON using injected DurableApi and save via Rust `saveExport`.
        const reader = durableApi ?? options?.getDurableApi?.()
        if (!reader) throw new Error('Durable reader unavailable for project export.')
        const { DEFAULT_EXPORT_CHOICES, downloadDurableBatch } = await import('../../studio/src/durableExport')
        let saved = false
        let saveAttempted = false
        const built = await downloadDurableBatch(
          batch,
          members,
          format,
          choices ?? DEFAULT_EXPORT_CHOICES,
          signal,
          {
            readHead: reader.readHead,
            readValues: reader.readValues,
            download: async (blob, outFilename) => {
              saveAttempted = true
              const bytes = new Uint8Array(await blob.arrayBuffer())
              saved = await invoke<boolean>('saveExport', {
                format,
                filename: outFilename.slice(0, 255),
                data: bytesToBase64(bytes),
              })
            },
          },
        )
        checkAborted(signal)
        if (!built) return false
        return saveAttempted && !saved ? 'cancelled' : saved
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopBatchError(reason)
      }
    },

    async exportBatchCompare(exportOptions) {
      try {
        const { batchCompareExportBlob, batchCompareExportStem } = await import('../../studio/src/compareExport')
        const blob = await batchCompareExportBlob(exportOptions)
        if (exportOptions.canDownload && !exportOptions.canDownload()) return
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const stem = batchCompareExportStem(exportOptions.baseline, exportOptions.target, exportOptions.result)
        const filename = createExportFilename(stem, exportOptions.format, 'batch-compare').slice(0, 255)
        await invoke<boolean>('saveExport', {
          format: exportOptions.format,
          filename,
          data: bytesToBase64(bytes),
        })
      } catch (reason) {
        throw toDesktopBatchError(reason)
      }
    },

    createSchemaPersistence(projectContextId, initial) {
      const persistence = createDesktopSchemaPersistence({
        projectId: projectContextId,
        initial: {
          schemaRevisionId: initial.schemaRevisionId,
          extractionSchemaId: initial.extractionSchemaId,
          revisionNumber: initial.revisionNumber,
          recordDescription: initial.recordDescription,
          recordScope: initial.recordScope,
          schemaNodes: initial.schemaNodes,
          stabilisedAt: initial.stabilisedAt,
        },
        onMutated: () => notifyMutated(),
        invoke,
      })
      persistence.modelContext = revision => ({
        projectContextId,
        extractionSchemaId: revision.extractionSchemaId,
        schemaRevisionId: revision.schemaRevisionId,
      })
      return persistence
    },

    schemaChatTransport: expectedModels => createBatchPreparationChatTransport(invoke, expectedModels, options?.getWorkspace),

    capabilities: {
      schemaSuggestions: Boolean(options?.getWorkspace),
      // Desktop keys live in the local connection manager. Never use Studio's browser key handoff.
      onKeyRequired: () => {},
      liveEstimate: true,
      batchCompareProjection: true,
      ...(options?.confirmBatchAction
        ? {
            confirmBatchAction: async (action: BatchActionConfirmation): Promise<boolean> => {
              const wsBefore = options.getWorkspace?.()
              const binding = wsBefore ? extractionModelBinding(wsBefore) : ''
              const snapBefore = wsBefore
                ? extractDestinations(wsBefore)
                : { fields: undefined, reasoning: undefined }
              const raw = await options.confirmBatchAction!(action)
              const confirmed = typeof raw === 'boolean' ? raw : raw.confirmed
              if (!confirmed) {
                pendingConfirmedOpen = null
                return false
              }
              if (action.kind === 'open' || action.kind === 'rerun') {
                const pinnedTarget =
                  typeof raw === 'object' && raw.target ? { ...raw.target } : snapBefore.fields ? { ...snapBefore.fields } : undefined
                const pinnedReasoning =
                  typeof raw === 'object' && raw.reasoningTarget !== undefined
                    ? (raw.reasoningTarget ? { ...raw.reasoningTarget } : null)
                    : (snapBefore.reasoning ? { ...snapBefore.reasoning } : null)
                const normalizedReasoning =
                  pinnedTarget && pinnedReasoning && !sameTarget(pinnedTarget, pinnedReasoning)
                    ? pinnedReasoning
                    : null
                pendingConfirmedOpen = pinnedTarget
                  ? {
                      binding,
                      actionKey: batchOpenActionKey({
                        kind: action.kind,
                        projectContextId: action.projectContextId,
                        schemaRevisionId: action.schemaRevisionId,
                        strategy: action.strategy,
                        sourceDocumentIds: action.sourceDocumentIds,
                      }),
                      target: pinnedTarget,
                      reasoningTarget: normalizedReasoning,
                    }
                  : null
              }
              return true
            },
          }
        : {}),
    },
  }
}

export const desktopBatchApi: BatchApi = createDesktopBatchApi()
