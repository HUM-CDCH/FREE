import { createContext, useContext } from 'react'
import type { ExportChoices, ExportFormat } from 'extraction-result-export'
import type { ExtractionMethodIntent } from 'extraction/extraction-method'
import type { BatchCompareProjectionsResponse } from '../shared/batchCompare.contract'
import type {
  BatchExtraction,
  BatchExtractionEstimateRequest,
  BatchExtractionEstimateResponse,
} from '../shared/batchExtraction.contract'
import type { BatchSchemaSuggestion } from '../shared/batchSchemaSuggestion.contract'
import type { ExtractionStrategy } from '../shared/extraction.contract'
import type { chatRecipients, ModelConfig } from '../shared/modelConfig.contract'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import type { BatchComparisonResult } from './batchComparison'
import type { CompareExportFormat } from './compareExport'
import type { SchemaEditorPersistence } from './currentSchemaRevision'
import {
  defaultHttpDurableApi,
  DESKTOP_HTTP_FORBIDDEN_ERROR,
  type DurableApi,
} from './durableApi'
import type { BatchExportMember } from './durableExport'
import type { ComparisonBasis } from './extractionResultDiff'
import type { BatchCompareRow } from './projectContexts/batchCompareRows'
import * as batchExtractionsHttp from './projectContexts/batchExtractions'
import * as providerConfigData from './providerConfig/providerConfig.data'
import type { SavedMethodSource } from './savedMethod'
import * as schemaRevisionsHttp from './schemaRevisions'
import type { SchemaChatTransport } from './useSchemaChat'

export { DESKTOP_HTTP_FORBIDDEN_ERROR }

export type ProjectExtractionsResponse = Awaited<
  ReturnType<typeof batchExtractionsHttp.listProjectExtractions>
>
export type OpenBatchExtractionRequest = {
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  sourceDocumentIds: readonly string[]
  force?: boolean
  method: ExtractionMethodIntent
}
export type OpenBatchExtractionResponse = Awaited<
  ReturnType<typeof batchExtractionsHttp.openBatchExtraction>
>
export type CompareBatchExtractionsParams = {
  projectContextId: string
  baselineBatchId: string
  targetBatchId: string
}
export type ExtractionSchemaListItem = Awaited<
  ReturnType<typeof schemaRevisionsHttp.listExtractionSchemas>
>[number]

export type BatchActionConfirmation = {
  kind: 'open' | 'rerun' | 'resume' | 'stop'
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  sourceDocumentIds: readonly string[]
  batch?: BatchExtraction
}

/** A host can resolve connection names and credential changes that are absent from model keys. */
export type BatchExtractionRecipients = { binding: string; label: string; unavailableReason: string | null }

export type BatchCompareExportOptions = {
  result: BatchComparisonResult
  rows: readonly BatchCompareRow[]
  baseline: BatchExtraction
  target: BatchExtraction
  basis: ComparisonBasis
  scopeLabel: string
  format: CompareExportFormat
  canDownload?: () => boolean
}

export type BatchApiCapabilities = {
  /** Whether Batch Schema Suggestions (common fields from selected sources) are supported. Defaults to true on Web. */
  schemaSuggestions?: boolean
  /** Whether pre-start duration estimates are supported. Defaults to true on Web. */
  liveEstimate?: boolean
  /** Whether the server-side batch compare projection endpoint is supported. Defaults to true on Web. */
  batchCompareProjection?: boolean
  /** Called when a background suggestion reports `model_key_required`. Defaults to Web's `requestModelKeyResend`. */
  onKeyRequired?: () => void
  /** Optional batch-level confirmation / consent gate before opening, re-running, resuming, or stopping a batch. */
  confirmBatchAction?: (action: BatchActionConfirmation) => Promise<boolean>
}

/**
 * Single transport contract backing Studio's Batch Extractions orchestrators:
 * `BatchExtractionsPanel`, `BatchPreparation`, `BatchCompareScreen`, `useProjectBatches`,
 * `useSavedMethod`, and project batch exports.
 *
 * Web Studio defaults to `defaultHttpBatchApi`. Desktop injects an IPC-backed implementation
 * via `<BatchApiProvider>` and activates `setDefaultBatchApiForbidden(true)` so any accidental
 * uninjected HTTP call fails closed immediately.
 */
export type BatchApi = {
  listProjectExtractions: (
    projectContextId: string,
    signal?: AbortSignal,
  ) => Promise<ProjectExtractionsResponse>
  readBatchHistory: typeof batchExtractionsHttp.readBatchHistory
  openBatchExtraction: (
    request: OpenBatchExtractionRequest,
    signal?: AbortSignal,
  ) => Promise<OpenBatchExtractionResponse>
  estimateBatchExtraction: (
    request: BatchExtractionEstimateRequest,
    signal?: AbortSignal,
  ) => Promise<BatchExtractionEstimateResponse>
  compareBatchExtractions: (
    params: CompareBatchExtractionsParams,
    signal?: AbortSignal,
  ) => Promise<BatchCompareProjectionsResponse>
  listExtractionSchemas: (
    projectContextId: string,
    limit?: number,
    signal?: AbortSignal,
  ) => Promise<ExtractionSchemaListItem[]>
  readSavedMethod: (signal?: AbortSignal) => Promise<SavedMethodSource>
  /** Optional subscription invoked when the saved extraction method changes locally. */
  subscribeSavedMethod?: (listener: (config: ModelConfig) => void) => () => void
  listSchemaSuggestions: (
    projectContextId: string,
    signal?: AbortSignal,
    documentsOnly?: boolean,
  ) => Promise<BatchSchemaSuggestion[]>
  /** Desktop resolves labels and credential generations from its live workspace. */
  getChatRecipients?: () => ReturnType<typeof chatRecipients>
  getExtractionRecipients?: () => BatchExtractionRecipients
  createSchemaSuggestion: (
    projectContextId: string,
    sourceDocumentIds: readonly string[],
    expectedModels: string,
    signal?: AbortSignal,
  ) => Promise<BatchSchemaSuggestion>
  applySchemaSuggestion: (
    projectContextId: string,
    batchSchemaSuggestionId: string,
    signal?: AbortSignal,
  ) => Promise<BatchSchemaSuggestion>
  stopSchemaSuggestion: (
    projectContextId: string,
    batchSchemaSuggestionId: string,
    signal?: AbortSignal,
  ) => Promise<BatchSchemaSuggestion>
  retrySchemaSuggestion: (
    projectContextId: string,
    batchSchemaSuggestionId: string,
    expectedAttempt: number,
    expectedModels: string,
    signal?: AbortSignal,
  ) => Promise<BatchSchemaSuggestion>
  exportBatch: (
    batch: { batchExtractionId: string; name: string },
    members: readonly BatchExportMember[],
    format: ExportFormat,
    choices?: ExportChoices,
    signal?: AbortSignal,
    durableApi?: Pick<DurableApi, 'readHead' | 'readValues'>,
  ) => Promise<boolean | 'cancelled'>
  exportBatchCompare: (options: BatchCompareExportOptions) => Promise<void>
  /** Optional schema persistence override for BatchPreparation's embedded template editor (Desktop IPC). */
  createSchemaPersistence?: (
    projectContextId: string,
    initial: SchemaRevision,
  ) => SchemaEditorPersistence
  /** Optional chat transport override for BatchPreparation's embedded schema chat (Desktop IPC). */
  schemaChatTransport?: (expectedModels: string) => SchemaChatTransport
  capabilities?: BatchApiCapabilities
}

let defaultBatchHttpForbidden = false

function optionalExport<T>(mod: object, key: string): T | undefined {
  try {
    const value = (mod as Record<string, unknown>)[key]
    return typeof value === 'function' ? (value as T) : undefined
  } catch {
    return undefined
  }
}

/**
 * Extracts a structured error code from either `BatchRequestError`, `SchemaRevisionRequestError`,
 * or any IPC / error object carrying a string `code` property.
 */
export function extractBatchErrorCode(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return null
}

/**
 * Desktop builds call `setDefaultBatchApiForbidden(true)` at startup so any Studio batch orchestrator
 * rendered outside `<BatchApiProvider>` fails closed immediately instead of issuing browser fetches.
 */
export function setDefaultBatchApiForbidden(forbidden: boolean): void {
  defaultBatchHttpForbidden = forbidden
  optionalExport<typeof batchExtractionsHttp.setBatchHttpForbidden>(
    batchExtractionsHttp,
    'setBatchHttpForbidden',
  )?.(forbidden)
}

export function isDefaultBatchApiForbidden(): boolean {
  return defaultBatchHttpForbidden
}

export function assertDefaultBatchApiAllowed(): void {
  if (defaultBatchHttpForbidden) {
    throw new Error(DESKTOP_HTTP_FORBIDDEN_ERROR)
  }
}

/** Studio Web's default HTTP-backed `BatchApi`, delegating directly to existing HTTP modules. */
export const defaultHttpBatchApi: BatchApi = {
  listProjectExtractions(projectContextId, signal) {
    assertDefaultBatchApiAllowed()
    return signal === undefined
      ? batchExtractionsHttp.listProjectExtractions(projectContextId)
      : batchExtractionsHttp.listProjectExtractions(projectContextId, signal)
  },
  readBatchHistory(projectContextId, request, signal) {
    assertDefaultBatchApiAllowed()
    return batchExtractionsHttp.readBatchHistory(projectContextId, request, signal)
  },
  openBatchExtraction(request, signal) {
    assertDefaultBatchApiAllowed()
    return signal === undefined
      ? batchExtractionsHttp.openBatchExtraction(request)
      : batchExtractionsHttp.openBatchExtraction(request, signal)
  },
  estimateBatchExtraction(request, signal) {
    assertDefaultBatchApiAllowed()
    return signal === undefined
      ? batchExtractionsHttp.estimateBatchExtraction(request)
      : batchExtractionsHttp.estimateBatchExtraction(request, signal)
  },
  compareBatchExtractions(params, signal) {
    assertDefaultBatchApiAllowed()
    return signal === undefined
      ? batchExtractionsHttp.compareBatchExtractions(params)
      : batchExtractionsHttp.compareBatchExtractions(params, signal)
  },
  listExtractionSchemas(projectContextId, limit, signal) {
    assertDefaultBatchApiAllowed()
    if (signal !== undefined) {
      return schemaRevisionsHttp.listExtractionSchemas(projectContextId, limit, signal)
    }
    if (limit !== undefined) {
      return schemaRevisionsHttp.listExtractionSchemas(projectContextId, limit)
    }
    return schemaRevisionsHttp.listExtractionSchemas(projectContextId)
  },
  async readSavedMethod(signal) {
    assertDefaultBatchApiAllowed()
    const { config, deployment } =
      signal === undefined
        ? await providerConfigData.getModelConfig()
        : await providerConfigData.getModelConfig(signal)
    return { config, deployment }
  },
  subscribeSavedMethod(listener) {
    assertDefaultBatchApiAllowed()
    return providerConfigData.onModelConfigSaved(listener)
  },
  listSchemaSuggestions(projectContextId, signal, documentsOnly) {
    assertDefaultBatchApiAllowed()
    return batchExtractionsHttp.listBatchSchemaSuggestions(projectContextId, signal, documentsOnly)
  },
  createSchemaSuggestion(projectContextId, sourceDocumentIds, expectedModels, signal) {
    assertDefaultBatchApiAllowed()
    return batchExtractionsHttp.createBatchSchemaSuggestion(projectContextId, sourceDocumentIds, expectedModels, signal)
  },
  applySchemaSuggestion(projectContextId, batchSchemaSuggestionId, signal) {
    assertDefaultBatchApiAllowed()
    return signal === undefined
      ? batchExtractionsHttp.applyBatchSchemaSuggestion(projectContextId, batchSchemaSuggestionId)
      : batchExtractionsHttp.applyBatchSchemaSuggestion(
          projectContextId,
          batchSchemaSuggestionId,
          signal,
        )
  },
  stopSchemaSuggestion(projectContextId, batchSchemaSuggestionId, signal) {
    assertDefaultBatchApiAllowed()
    return signal === undefined
      ? batchExtractionsHttp.stopBatchSchemaSuggestion(projectContextId, batchSchemaSuggestionId)
      : batchExtractionsHttp.stopBatchSchemaSuggestion(
          projectContextId,
          batchSchemaSuggestionId,
          signal,
        )
  },
  retrySchemaSuggestion(projectContextId, batchSchemaSuggestionId, expectedAttempt, expectedModels, signal) {
    assertDefaultBatchApiAllowed()
    return batchExtractionsHttp.retryBatchSchemaSuggestion(
      projectContextId, batchSchemaSuggestionId, expectedAttempt, expectedModels, signal,
    )
  },
  async exportBatch(batch, members, format, choices, signal, durableApi) {
    assertDefaultBatchApiAllowed()
    const mod = await import('./durableExport')
    const resolvedChoices = choices ?? mod.DEFAULT_EXPORT_CHOICES
    const transport =
      durableApi && durableApi !== defaultHttpDurableApi
        ? { readHead: durableApi.readHead, readValues: durableApi.readValues }
        : undefined
    if (transport === undefined && signal === undefined) {
      return mod.downloadDurableBatch(batch, members, format, resolvedChoices)
    }
    return mod.downloadDurableBatch(batch, members, format, resolvedChoices, signal, transport)
  },
  async exportBatchCompare(options) {
    assertDefaultBatchApiAllowed()
    const mod = await import('./compareExport')
    await mod.downloadBatchCompareExport(options)
  },
}

/** Resolves the default HTTP `BatchApi` or throws `desktop_http_forbidden` when fail-closed Desktop mode is active. */
export function getDefaultBatchApi(): BatchApi {
  assertDefaultBatchApiAllowed()
  return defaultHttpBatchApi
}

export const BatchApiContext = createContext<BatchApi | null>(null)

export function useBatchApi(): BatchApi {
  const injected = useContext(BatchApiContext)
  if (injected) return injected
  return getDefaultBatchApi()
}
