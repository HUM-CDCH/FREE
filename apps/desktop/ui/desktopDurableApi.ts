import type {
  DurableCellReceipt,
  DurableCorrectionReceipt,
  DurableHistory,
  DurableHistorySummary,
  DurablePage,
} from 'extraction/durable-types'
import { decodeParsedDocument } from 'extraction/parsed-document'
import { createExportFilename, exportFilename } from 'extraction-result-export'
import type { DocumentHistory, ValueHistory } from '../../studio/shared/documentHistory.contract'
import type { ExtractionModelListing } from '../../studio/shared/extraction.contract'
import type { DurableApi, DurableValuesQuery } from '../../studio/src/durableApi'
import type { DurableState, PinnedExtractionSource } from '../../studio/src/durableExtractionApi'
import type { Target } from '../src/connections.ts'
import { bytesToBase64, makeAbortError } from './desktopChat.ts'
import {
  getDesktopSchemaRevision,
  listDesktopSchemaRevisions,
  type DesktopInvoke,
} from './desktopSchema.ts'
import { call } from './native.ts'
import {
  type DesktopWorkspaceState,
  effectiveRoleTarget,
  errorCodeOf,
  explainDesktopError,
  isCodexRuntimeUsable,
  providers,
} from './session.ts'

const TRANSIENT_DESKTOP_CODES: ReadonlySet<string> = new Set([
  'project_busy',
  'service_unavailable',
])

const PAGE_LIMIT = 500

function toDesktopError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const code = errorCodeOf(reason)
  return Object.assign(new Error(explainDesktopError(reason)), { code })
}

export function isDesktopTransientReadError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return TRANSIENT_DESKTOP_CODES.has((error as { code: string }).code)
  }
  return TRANSIENT_DESKTOP_CODES.has(errorCodeOf(error))
}

function normalizePageQuery(query: DurableValuesQuery): Record<string, number | string> {
  const out: Record<string, number | string> = {}
  for (const key of ['snapshotVersion', 'assessmentVersion', 'feedbackVersion', 'offset', 'limit'] as const) {
    const raw = query[key]
    if (raw === undefined || raw === null || raw === '') continue
    const num = typeof raw === 'number' ? raw : Number(raw)
    if (Number.isInteger(num) && num >= 0) out[key] = num
  }
  if (typeof query.valueId === 'string' && query.valueId.length > 0) {
    out.valueId = query.valueId
  }
  return out
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError()
}

/**
 * Loads a Desktop source revision or extraction's pinned `ParsedDocument` + Markdown via `parsedDocument`.
 * Returns `null` when the sidecar reports `parsed_document_unavailable` so viewers can gracefully fall back.
 */
export async function readDesktopParsedDocument(
  id: string,
  signal?: AbortSignal,
  invoke: DesktopInvoke = call,
): Promise<PinnedExtractionSource | null> {
  checkAborted(signal)
  try {
    const raw = await invoke<{ document: unknown; markdown: string }>('parsedDocument', { id })
    checkAborted(signal)
    return {
      document: decodeParsedDocument(raw.document),
      markdown: typeof raw.markdown === 'string' ? raw.markdown : '',
    }
  } catch (reason) {
    if (signal?.aborted) throw makeAbortError()
    const code = errorCodeOf(reason)
    if (code === 'parsed_document_unavailable') return null
    throw toDesktopError(reason)
  }
}

export type DesktopWorkspaceModelSource = Pick<
  DesktopWorkspaceState,
  'connections' | 'roles' | 'effectiveRoles' | 'sessionMissing' | 'codexRuntime'
>

/**
 * Builds Studio's `ExtractionModelListing` from Desktop's active saved connections so
 * `DurableInputs` ("Change inputs") lets researchers pick any configured local/API target.
 */
export function buildDesktopExtractionModelListing(
  workspace: DesktopWorkspaceModelSource | null | undefined,
): ExtractionModelListing | null {
  if (!workspace || workspace.connections.length === 0) return null
  const missing = new Set(workspace.sessionMissing ?? [])
  const codexUsable = isCodexRuntimeUsable(workspace.codexRuntime)
  const models: ExtractionModelListing['models'] = workspace.connections.map((conn: Target) => {
    const serving = !missing.has(conn.id) && (conn.provider !== 'codex-cli' || codexUsable)
    return {
      key: conn.id,
      repo: `${conn.model} · ${providers[conn.provider]} (${conn.baseUrl})`,
      roles: ['fields', 'reasoning'],
      reachable: serving,
      serving,
    }
  })
  const defaultFields = workspace.roles.fields
    ?? effectiveRoleTarget(workspace as DesktopWorkspaceState, 'extract')
    ?? workspace.connections[0]!
  const defaultReasoning = workspace.roles.reasoning ?? defaultFields
  return {
    defaults: {
      fields: defaultFields.id,
      reasoning: defaultReasoning.id,
    },
    models,
  }
}

export function createDesktopDurableApi(
  invoke: DesktopInvoke = call,
  options?: {
    onMutate?: () => void
    getWorkspace?: () => DesktopWorkspaceModelSource | null | undefined
  },
): DurableApi {
  const notifyMutated = () => { options?.onMutate?.() }
  return {
    async readHead(extractionId, signal) {
      checkAborted(signal)
      try {
        const state = await invoke<DurableState>('durableRead', { id: extractionId })
        checkAborted(signal)
        return state
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async readValues(extractionId, query, signal) {
      checkAborted(signal)
      try {
        const base = normalizePageQuery(query)
        let page = await invoke<DurablePage>('durablePage', {
          id: extractionId,
          limit: PAGE_LIMIT,
          ...base,
        })
        checkAborted(signal)
        while (page.next) {
          const more = await invoke<DurablePage>('durablePage', {
            id: extractionId,
            limit: PAGE_LIMIT,
            ...normalizePageQuery(page.next as DurableValuesQuery),
          })
          checkAborted(signal)
          page = { ...more, values: [...page.values, ...more.values] }
        }
        return page
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async readValue(extractionId, valueId, query, signal) {
      checkAborted(signal)
      try {
        const page = await invoke<DurablePage>('durablePage', {
          id: extractionId,
          valueId,
          snapshotVersion: query.snapshotVersion,
          ...(query.feedbackVersion !== undefined ? { feedbackVersion: query.feedbackVersion } : {}),
          ...(query.assessmentVersion !== undefined ? { assessmentVersion: query.assessmentVersion } : {}),
        })
        checkAborted(signal)
        return page
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async saveCorrection(extractionId, valueId, body) {
      try {
        const receipt = await invoke<DurableCorrectionReceipt>('durableSaveCorrection', {
          id: extractionId,
          valueId,
          snapshotVersion: body.snapshotVersion,
          expectedRevision: body.expectedRevision,
          action: body.action,
          ...(body.value !== undefined ? { value: body.value } : {}),
          ...(body.choices && body.choices.length > 0 ? { choices: body.choices } : {}),
          included: body.included,
          evidence: body.evidence,
        })
        notifyMutated()
        return receipt
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    async saveCell(extractionId, valueId, body) {
      try {
        const receipt = await invoke<DurableCellReceipt>('durableSaveCellApproval', {
          id: extractionId,
          valueId,
          snapshotVersion: body.snapshotVersion,
          expectedRevision: body.expectedRevision,
          ...(body.path !== undefined ? { path: [...body.path] } : {}),
          ...(body.paths !== undefined ? { paths: body.paths.map(p => [...p]) } : {}),
          ...(body.approved !== undefined ? { approved: body.approved } : {}),
          ...(body.value !== undefined ? { value: body.value } : {}),
        })
        notifyMutated()
        return receipt
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    async readSource(extractionId, signal) {
      checkAborted(signal)
      try {
        const raw = await invoke<{ document: unknown; markdown: string }>('parsedDocument', { id: extractionId })
        checkAborted(signal)
        return {
          document: decodeParsedDocument(raw.document),
          markdown: typeof raw.markdown === 'string' ? raw.markdown : '',
        }
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async control(extractionId, body) {
      try {
        const receipt = await invoke<Awaited<ReturnType<DurableApi['control']>>>('durableCommand', {
          id: extractionId,
          commandId: body.id,
          expectedVersion: body.expectedVersion,
          action: body.action,
        })
        notifyMutated()
        return receipt
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    async finalize(extractionId, cut) {
      try {
        await invoke('durableFinalize', {
          id: extractionId,
          snapshotVersion: cut.snapshotVersion,
          feedbackVersion: cut.feedbackVersion,
        })
        notifyMutated()
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    async saveSelection(extractionId, body) {
      try {
        const connections = options?.getWorkspace?.()?.connections ?? []
        let target: Target | undefined
        if (body.targetId !== undefined) {
          target = connections.find(conn => conn.id === body.targetId)
          if (!target) throw toDesktopError('connection_changed')
        } else if (
          body.method
          && typeof body.method === 'object'
          && 'models' in body.method
          && body.method.models
          && typeof body.method.models === 'object'
          && 'fields' in body.method.models
          && typeof (body.method.models as { fields?: unknown }).fields === 'string'
        ) {
          const modelKey = (body.method.models as { fields: string }).fields
          target = connections.find(conn => conn.id === modelKey)
        }
        await invoke('durableSaveSelection', {
          id: extractionId,
          expectedVersion: body.expectedVersion,
          schemaRevisionId: body.schemaRevisionId,
          ...(body.method !== undefined ? { method: body.method } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(body.startPage !== undefined ? { startPage: body.startPage } : {}),
          ...(body.catalogConcurrency !== undefined ? { catalogConcurrency: body.catalogConcurrency } : {}),
        })
        notifyMutated()
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    async adoptSelection(extractionId, body) {
      try {
        await invoke('durableAdoptSelection', {
          id: extractionId,
          expectedVersion: body.expectedVersion,
          selectionId: body.selectionId,
          reprocessValueIds: [...body.reprocessValueIds],
        })
        notifyMutated()
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    async readHistory(extractionId, signal, historyOptions) {
      checkAborted(signal)
      try {
        const history = await invoke<DurableHistory>('durableHistory', {
          id: extractionId,
          ...(historyOptions?.valueId !== undefined ? { valueId: historyOptions.valueId } : {}),
          ...(historyOptions?.includeSnapshots !== undefined
            ? { includeSnapshots: historyOptions.includeSnapshots }
            : {}),
        })
        checkAborted(signal)
        return history
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async readHistorySummary(extractionId, signal) {
      checkAborted(signal)
      try {
        const summary = await invoke<DurableHistorySummary>('durableHistory', { id: extractionId, summary: true })
        checkAborted(signal)
        return summary
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async readDocumentHistory(projectContextId, sourceDocumentId, signal) {
      checkAborted(signal)
      try {
        const history = await invoke<DocumentHistory>('documentHistory', {
          projectId: projectContextId,
          sourceDocumentId,
        })
        checkAborted(signal)
        return history
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async readValueHistory(projectContextId, sourceDocumentId, extractionId, valueId, signal) {
      checkAborted(signal)
      try {
        const history = await invoke<ValueHistory>('valueHistory', {
          projectId: projectContextId,
          sourceDocumentId,
          extractionId,
          valueId,
        })
        checkAborted(signal)
        return history
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async readExtractionModels(signal) {
      checkAborted(signal)
      return buildDesktopExtractionModelListing(options?.getWorkspace?.())
    },

    getTargetLimits(targetId) {
      const workspace = options?.getWorkspace?.()
      if (!workspace || workspace.connections.length === 0) return null
      const matched = targetId
        ? workspace.connections.find(conn => conn.id === targetId)
        : effectiveRoleTarget(workspace as DesktopWorkspaceState, 'extract') ?? workspace.connections[0]
      if (!matched) return null
      return { contextTokens: matched.contextTokens, maxTokens: matched.maxTokens }
    },

    async listSchemaRevisions(_projectContextId, extractionSchemaId, limit, signal) {
      checkAborted(signal)
      try {
        const list = await listDesktopSchemaRevisions(extractionSchemaId, invoke, limit)
        checkAborted(signal)
        return list
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async getSchemaRevision(_projectContextId, _extractionSchemaId, schemaRevisionId, signal) {
      checkAborted(signal)
      try {
        const rev = await getDesktopSchemaRevision(schemaRevisionId, invoke)
        checkAborted(signal)
        return rev
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async exportResult(fixed, format, choices, sourceName, signal) {
      checkAborted(signal)
      try {
        const filename = exportFilename(sourceName, fixed.page.snapshotVersion, format)
        const saved = await invoke<boolean>('export', {
          id: fixed.state.extractionId,
          snapshotVersion: fixed.page.snapshotVersion,
          feedbackVersion: fixed.page.feedbackVersion,
          format,
          choices,
          filename,
        })
        checkAborted(signal)
        return saved
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopError(reason)
      }
    },

    async exportCompare(options) {
      try {
        const { documentCompareExportBlob } = await import('../../studio/src/compareExport')
        const blob = await documentCompareExportBlob(options)
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const filename = createExportFilename(options.sourceDocumentName, options.format, 'compare-runs')
        await invoke<boolean>('saveExport', {
          format: options.format,
          filename,
          data: bytesToBase64(bytes),
        })
      } catch (reason) {
        throw toDesktopError(reason)
      }
    },

    isTransientReadError: isDesktopTransientReadError,

    capabilities: {
      localSelectionControls: true,
      exportCompleteMessage: 'Export saved.',
    },
  }
}

export const desktopDurableApi: DurableApi = createDesktopDurableApi()
