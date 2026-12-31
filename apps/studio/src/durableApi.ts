import { createContext, useContext } from 'react'
import type {
  DurableCellReceipt,
  DurableCorrectionReceipt,
  DurableHistory,
  DurableHistorySummary,
  DurablePage,
} from 'extraction/durable-types'
import type { ExportChoices, ExportFormat } from 'extraction-result-export'
import type { DocumentHistory, ValueHistory } from '../shared/documentHistory.contract'
import type { ExtractionModelListing } from '../shared/extraction.contract'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import * as studioApi from './api'
import * as durableHttp from './durableExtractionApi'
import type { DurableState, PinnedExtractionSource } from './durableExtractionApi'
import * as schemaRevisionsHttp from './schemaRevisions'
import type { SchemaSyncEvent } from './schemaRevisions'
import type { CompareExportCut, CompareExportFormat, DocumentCompareExportGroup } from './compareExport'
import type { ExtractionResultDiff } from './extractionResultDiff'
import type { Fixed } from './durableExport'

export type DurableValuesQuery = Record<string, string | number>

export type DurableValueQuery = {
  snapshotVersion: number
  feedbackVersion?: number
  assessmentVersion?: number
}

export type DurableCorrectionSaveBody = {
  expectedRevision: number
  snapshotVersion: number
  action: 'APPROVED' | 'EDITED' | 'REJECTED' | 'PENDING'
  value: unknown
  included: boolean
  evidence: { anchorId: string; occurrenceIds: string[] }[]
  choices?: { path: string[]; value: unknown }[]
}

export type DurableCellSaveBody = {
  snapshotVersion: number
  expectedRevision: number
  path?: readonly (string | number)[]
  paths?: readonly (readonly (string | number)[])[]
  approved?: boolean
  value?: unknown
}

export type DurableControlBody = {
  id: string
  expectedVersion: number
  action: string
}

export type DurableControlReceipt = {
  controlVersion: number
  status: DurableState['status']
  pendingResume: boolean
}

export type DurableFinalizeCut = {
  snapshotVersion: number
  feedbackVersion: number
}

export type DurableSelectionSaveBody = {
  expectedVersion: number
  /** Optional explicit control version fence (Desktop mirrors `expectedVersion`). */
  expectedControlVersion?: number
  schemaRevisionId: string
  method: unknown
  /** Desktop saved model target key (full descriptor or legacy `<connectionId>::<modelId>` / `<connectionId>`) for Field values. */
  targetId?: string
  /** Desktop saved model target key for Reasoning (`undefined` = keep unchanged, `null` = follow Field values). */
  reasoningTargetId?: string | null
  startPage?: number | null
  catalogConcurrency?: number
}

export type DurableHistoryOptions = {
  valueId?: string
  includeSnapshots?: boolean
}

export type DurableAdoptSelectionBody = {
  expectedVersion: number
  selectionId: string
  reprocessValueIds: readonly string[]
}

export type DocumentCompareExportOptions = {
  diff: ExtractionResultDiff
  rows: readonly DocumentCompareExportGroup[]
  sourceDocumentName: string
  earlierLabel: string
  laterLabel: string
  scopeLabel: string
  format: CompareExportFormat
  baselineCut?: CompareExportCut | null
  targetCut?: CompareExportCut | null
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
}

export type DurableApiCapabilities = {
  /** Enables local-first Start page & Concurrent requests controls inside DurableInputs. */
  localSelectionControls?: boolean
  /** Custom completion status shown after exportResult resolves (Web defaults to browser download text). */
  exportCompleteMessage?: string
}

/** Host-registered lifecycle handle exposed by `DurableResults` for quit/navigation flush guards. */
export type DurableResultsFlushHandle = {
  flush: () => Promise<void>
  hasPending: () => boolean
  setLocked: (locked: boolean) => void
}

/**
 * Single transport contract backing Studio's durable Results, History, Value History,
 * Input editing, Extraction Compare, and Export orchestrators.
 *
 * Web Studio defaults to `defaultHttpDurableApi`. Desktop injects an IPC-backed implementation
 * via `<DurableApiProvider>` and activates `setDefaultDurableApiForbidden(true)` so any accidental
 * uninjected HTTP call fails closed immediately.
 */
export type DurableApi = {
  readHead: (extractionId: string, signal?: AbortSignal) => Promise<DurableState>
  readValues: (extractionId: string, query: DurableValuesQuery, signal?: AbortSignal) => Promise<DurablePage>
  readValue: (extractionId: string, valueId: string, query: DurableValueQuery, signal?: AbortSignal) => Promise<DurablePage>
  saveCorrection: (extractionId: string, valueId: string, body: DurableCorrectionSaveBody) => Promise<DurableCorrectionReceipt>
  saveCell: (extractionId: string, valueId: string, body: DurableCellSaveBody) => Promise<DurableCellReceipt>
  readSource: (extractionId: string, signal?: AbortSignal) => Promise<PinnedExtractionSource>
  control: (extractionId: string, body: DurableControlBody) => Promise<DurableControlReceipt>
  finalize: (extractionId: string, cut: DurableFinalizeCut) => Promise<void>
  saveSelection: (extractionId: string, body: DurableSelectionSaveBody) => Promise<void>
  adoptSelection: (extractionId: string, body: DurableAdoptSelectionBody) => Promise<void>
  readHistory: (extractionId: string, signal?: AbortSignal, options?: DurableHistoryOptions) => Promise<DurableHistory>
  readHistorySummary: (extractionId: string, signal?: AbortSignal) => Promise<DurableHistorySummary>
  readDocumentHistory: (projectContextId: string, sourceDocumentId: string, signal?: AbortSignal, before?: string) => Promise<DocumentHistory>
  readValueHistory: (
    projectContextId: string,
    sourceDocumentId: string,
    extractionId: string,
    valueId: string,
    signal?: AbortSignal,
    before?: string,
  ) => Promise<ValueHistory>
  readExtractionModels: (signal?: AbortSignal) => Promise<ExtractionModelListing | null>
  /** Optional local connection token limits (Desktop) used by DurableInputs to cap Catalog budgets before saving. */
  getTargetLimits?: (
    targetId: string | null,
    reasoningTargetId?: string | null,
  ) => { contextTokens: number; maxTokens: number } | null
  listSchemaRevisions: (
    projectContextId: string,
    extractionSchemaId: string,
    limit?: number,
    signal?: AbortSignal,
    beforeRevisionNumber?: number,
  ) => Promise<SchemaRevisionSummary[]>
  getSchemaRevision: (
    projectContextId: string,
    extractionSchemaId: string,
    schemaRevisionId: string,
    signal?: AbortSignal,
  ) => Promise<SchemaRevision>
  exportResult: (
    fixed: Fixed,
    format: ExportFormat,
    choices: ExportChoices,
    sourceName: string,
    signal?: AbortSignal,
  ) => Promise<boolean | void>
  exportCompare: (options: DocumentCompareExportOptions) => Promise<void>
  isTransientReadError?: (error: unknown) => boolean
  subscribeSchemaSync?: (
    projectContextId: string,
    listener: (event: SchemaSyncEvent) => void,
  ) => () => void
  capabilities?: DurableApiCapabilities
}

export const DESKTOP_HTTP_FORBIDDEN_ERROR = 'desktop_http_forbidden'

let defaultHttpForbidden = false

function optionalExport<T>(mod: object, key: string): T | undefined {
  try {
    const value = (mod as Record<string, unknown>)[key]
    return typeof value === 'function' ? (value as T) : undefined
  } catch {
    return undefined
  }
}

/**
 * Desktop builds call `setDefaultDurableApiForbidden(true)` at startup so any Studio orchestrator
 * rendered outside `<DurableApiProvider>` (or any direct fallback to Studio's HTTP durable endpoints)
 * fails closed immediately instead of issuing unauthenticated browser fetches.
 */
export function setDefaultDurableApiForbidden(forbidden: boolean): void {
  defaultHttpForbidden = forbidden
  optionalExport<typeof durableHttp.setDurableHttpForbidden>(durableHttp, 'setDurableHttpForbidden')?.(forbidden)
}

export function isDefaultDurableApiForbidden(): boolean {
  return defaultHttpForbidden
}

export function assertDefaultDurableApiAllowed(): void {
  if (defaultHttpForbidden) {
    throw new Error(DESKTOP_HTTP_FORBIDDEN_ERROR)
  }
}

function buildValueQueryString(query: DurableValueQuery): string {
  const params = new URLSearchParams({ snapshotVersion: String(query.snapshotVersion) })
  if (query.feedbackVersion !== undefined) params.set('feedbackVersion', String(query.feedbackVersion))
  if (query.assessmentVersion !== undefined) params.set('assessmentVersion', String(query.assessmentVersion))
  return params.toString()
}

/** Studio Web's default HTTP-backed `DurableApi`, delegating to existing `durableExtractionApi` / `schemaRevisions` / export functions. */
export const defaultHttpDurableApi: DurableApi = {
  readHead(extractionId, signal) {
    assertDefaultDurableApiAllowed()
    const readDurableHead = optionalExport<typeof durableHttp.readDurableHead>(durableHttp, 'readDurableHead')
    if (readDurableHead) {
      return signal === undefined ? readDurableHead(extractionId) : readDurableHead(extractionId, signal)
    }
    const url = durableHttp.durableRoot(extractionId)
    return signal === undefined
      ? durableHttp.durableRequest<DurableState>(url)
      : durableHttp.durableRequest<DurableState>(url, undefined, signal)
  },
  readValues(extractionId, query, signal) {
    assertDefaultDurableApiAllowed()
    return signal === undefined
      ? durableHttp.readValues(extractionId, query)
      : durableHttp.readValues(extractionId, query, signal)
  },
  readValue(extractionId, valueId, query, signal) {
    assertDefaultDurableApiAllowed()
    const url = `${durableHttp.durableRoot(extractionId)}/values/${encodeURIComponent(valueId)}?${buildValueQueryString(query)}`
    return signal === undefined
      ? durableHttp.durableRequest<DurablePage>(url)
      : durableHttp.durableRequest<DurablePage>(url, undefined, signal)
  },
  saveCorrection(extractionId, valueId, body) {
    assertDefaultDurableApiAllowed()
    return durableHttp.durableRequest<DurableCorrectionReceipt>(
      `${durableHttp.durableRoot(extractionId)}/values/${encodeURIComponent(valueId)}`,
      body,
    )
  },
  saveCell(extractionId, valueId, body) {
    assertDefaultDurableApiAllowed()
    return durableHttp.durableRequest<DurableCellReceipt>(
      `${durableHttp.durableRoot(extractionId)}/values/${encodeURIComponent(valueId)}/cells`,
      body,
    )
  },
  readSource(extractionId, signal) {
    assertDefaultDurableApiAllowed()
    const url = `${durableHttp.durableRoot(extractionId)}/source`
    return signal === undefined
      ? durableHttp.durableRequest<PinnedExtractionSource>(url)
      : durableHttp.durableRequest<PinnedExtractionSource>(url, undefined, signal)
  },
  control(extractionId, body) {
    assertDefaultDurableApiAllowed()
    return durableHttp.durableRequest<DurableControlReceipt>(
      `${durableHttp.durableRoot(extractionId)}/control`,
      body,
    )
  },
  async finalize(extractionId, cut) {
    assertDefaultDurableApiAllowed()
    await durableHttp.durableRequest(`${durableHttp.durableRoot(extractionId)}/finalize`, cut)
  },
  async saveSelection(extractionId, body) {
    assertDefaultDurableApiAllowed()
    await durableHttp.durableRequest(`${durableHttp.durableRoot(extractionId)}/selection`, body)
  },
  async adoptSelection(extractionId, body) {
    assertDefaultDurableApiAllowed()
    await durableHttp.durableRequest(`${durableHttp.durableRoot(extractionId)}/adopt`, body)
  },
  readHistory(extractionId, signal) {
    assertDefaultDurableApiAllowed()
    const readDurableHistory = optionalExport<typeof durableHttp.readDurableHistory>(durableHttp, 'readDurableHistory')
    if (readDurableHistory) {
      return signal === undefined ? readDurableHistory(extractionId) : readDurableHistory(extractionId, signal)
    }
    const url = `${durableHttp.durableRoot(extractionId)}/history`
    return signal === undefined
      ? durableHttp.durableRequest<DurableHistory>(url)
      : durableHttp.durableRequest<DurableHistory>(url, undefined, signal)
  },
  readHistorySummary(extractionId, signal) {
    assertDefaultDurableApiAllowed()
    return signal === undefined
      ? durableHttp.readDurableHistorySummary(extractionId)
      : durableHttp.readDurableHistorySummary(extractionId, signal)
  },
  readDocumentHistory(projectContextId, sourceDocumentId, signal, before) {
    assertDefaultDurableApiAllowed()
    if (before) return durableHttp.readDocumentHistory(projectContextId, sourceDocumentId, signal, before)
    return signal === undefined
      ? durableHttp.readDocumentHistory(projectContextId, sourceDocumentId)
      : durableHttp.readDocumentHistory(projectContextId, sourceDocumentId, signal)
  },
  readValueHistory(projectContextId, sourceDocumentId, extractionId, valueId, signal, before) {
    assertDefaultDurableApiAllowed()
    if (before) return durableHttp.readValueHistory(projectContextId, sourceDocumentId, extractionId, valueId, signal, before)
    return signal === undefined
      ? durableHttp.readValueHistory(projectContextId, sourceDocumentId, extractionId, valueId)
      : durableHttp.readValueHistory(projectContextId, sourceDocumentId, extractionId, valueId, signal)
  },
  readExtractionModels(signal) {
    assertDefaultDurableApiAllowed()
    return signal === undefined ? studioApi.readExtractionModels() : studioApi.readExtractionModels(signal)
  },
  listSchemaRevisions(projectContextId, extractionSchemaId, limit, signal, beforeRevisionNumber) {
    assertDefaultDurableApiAllowed()
    if (beforeRevisionNumber !== undefined) {
      return schemaRevisionsHttp.listSchemaRevisions(projectContextId, extractionSchemaId, limit, signal, beforeRevisionNumber)
    }
    if (signal !== undefined) {
      return schemaRevisionsHttp.listSchemaRevisions(projectContextId, extractionSchemaId, limit, signal)
    }
    if (limit !== undefined) {
      return schemaRevisionsHttp.listSchemaRevisions(projectContextId, extractionSchemaId, limit)
    }
    return schemaRevisionsHttp.listSchemaRevisions(projectContextId, extractionSchemaId)
  },
  getSchemaRevision(projectContextId, extractionSchemaId, schemaRevisionId, signal) {
    assertDefaultDurableApiAllowed()
    return signal === undefined
      ? schemaRevisionsHttp.getSchemaRevision(projectContextId, extractionSchemaId, schemaRevisionId)
      : schemaRevisionsHttp.getSchemaRevision(projectContextId, extractionSchemaId, schemaRevisionId, signal)
  },
  async exportResult(fixed, format, choices, sourceName, signal) {
    assertDefaultDurableApiAllowed()
    const mod = await import('./durableExport')
    if (signal === undefined) {
      await mod.downloadDurableExport(fixed, format, choices, sourceName)
    } else {
      await mod.downloadDurableExport(fixed, format, choices, sourceName, signal)
    }
  },
  async exportCompare(options) {
    assertDefaultDurableApiAllowed()
    const mod = await import('./compareExport')
    await mod.downloadDocumentCompareExport(options)
  },
  subscribeSchemaSync(projectContextId, listener) {
    assertDefaultDurableApiAllowed()
    return schemaRevisionsHttp.subscribeProjectSchemaSync(projectContextId, listener)
  },
}

/** Resolves the default HTTP API or throws `desktop_http_forbidden` when fail-closed Desktop mode is active. */
export function getDefaultDurableApi(): DurableApi {
  assertDefaultDurableApiAllowed()
  return defaultHttpDurableApi
}

export const DurableApiContext = createContext<DurableApi | null>(null)

export function useDurableApi(): DurableApi {
  const injected = useContext(DurableApiContext)
  if (injected) return injected
  return getDefaultDurableApi()
}
