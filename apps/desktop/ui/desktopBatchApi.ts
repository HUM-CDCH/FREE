import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { createExportFilename } from 'extraction-result-export'
import type { BatchCompareProjectionsResponse } from '../../studio/shared/batchCompare.contract'
import type { BatchExtractionEstimateResponse } from '../../studio/shared/batchExtraction.contract'
import type { ModelConfig } from '../../studio/shared/modelConfig.contract'
import type { SchemaRevision } from '../../studio/shared/schemaRevision.contract'
import type {
  BatchActionConfirmation,
  BatchApi,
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
  assignedTarget,
  errorCodeOf,
  explainDesktopError,
  extractDestinations,
  type DesktopExtractionSchemaSummary,
  type DesktopWorkspaceState,
} from './session.ts'

export type DesktopBatchApiOptions = {
  getWorkspace?: () => DesktopWorkspaceState | undefined
  onMutate?: () => void
  confirmBatchAction?: (action: BatchActionConfirmation) => Promise<boolean>
  getDurableApi?: () => DurableApi | undefined
  providerConfigApi?: Pick<ProviderConfigApi, 'load' | 'subscribeSaved'> & Partial<Pick<DesktopProviderConfigApi, 'getCachedModelConfig'>>
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError()
}

function toDesktopBatchError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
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

function createBatchPreparationChatTransport(
  invoke: DesktopInvoke,
  getWorkspace?: () => DesktopWorkspaceState | undefined,
): SchemaChatTransport {
  const getTargets = () => {
    const ws = getWorkspace?.()
    if (!ws) return { chat: null as Target | null, schema: null as Target | null, extract: null as Target | null }
    return {
      chat: assignedTarget(ws, 'chat'),
      schema: assignedTarget(ws, 'schema'),
      extract: assignedTarget(ws, 'extract'),
    }
  }
  const base = desktopSchemaChatTransport({
    projectId: '',
    getCurrentSchema: () => null,
    hasExtraction: () => false,
    getChatTarget: () => getTargets().chat,
    getSchemaTarget: () => getTargets().schema,
    getExtractTarget: () => getTargets().extract,
    invoke,
  })
  return {
    ...base,
    disableRecovery: true,
    async edit(context, instruction, signal, operationId, history, offer, direct, where, editToken, capturedTargets) {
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

    async openBatchExtraction(request, signal) {
      checkAborted(signal)
      try {
        const workspace = options?.getWorkspace?.()
        const { fields: target, reasoning: reasoningTarget } = workspace
          ? extractDestinations(workspace)
          : { fields: undefined, reasoning: undefined }
        if (!target) throw toDesktopBatchError('connection_missing')
        const opened = await invoke<OpenBatchExtractionResponse>('openBatchExtraction', {
          projectId: request.projectContextId,
          schemaRevisionId: request.schemaRevisionId,
          strategy: request.strategy,
          sourceDocumentIds: [...request.sourceDocumentIds],
          ...(request.force !== undefined ? { force: request.force } : {}),
          method: request.method,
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

    async listSchemaSuggestions(_projectContextId, signal) {
      checkAborted(signal)
      return []
    },

    async createSchemaSuggestion() {
      throw new Error('Batch template suggestions are not available in Desktop.')
    },

    async applySchemaSuggestion() {
      throw new Error('Batch template suggestions are not available in Desktop.')
    },

    async stopSchemaSuggestion() {
      throw new Error('Batch template suggestions are not available in Desktop.')
    },

    async retrySchemaSuggestion() {
      throw new Error('Batch template suggestions are not available in Desktop.')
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
        const { batchCompareExportBlob } = await import('../../studio/src/compareExport')
        const blob = await batchCompareExportBlob(exportOptions)
        if (exportOptions.canDownload && !exportOptions.canDownload()) return
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const stem = `${exportOptions.target.extractionSchemaName}-rev${exportOptions.baseline.schemaRevisionNumber}-vs-rev${exportOptions.target.schemaRevisionNumber}`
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

    schemaChatTransport: createBatchPreparationChatTransport(invoke, options?.getWorkspace),

    capabilities: {
      schemaSuggestions: false,
      liveEstimate: false,
      batchCompareProjection: true,
      ...(options?.confirmBatchAction ? { confirmBatchAction: options.confirmBatchAction } : {}),
    },
  }
}

export const desktopBatchApi: BatchApi = createDesktopBatchApi()
