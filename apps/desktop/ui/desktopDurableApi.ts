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
import { sameCompatBaseUrl } from '../src/provider-url.ts'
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
  formatConnectionIdentity,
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
> & {
  connectionRecords?: DesktopWorkspaceState['connectionRecords']
}

export const DESKTOP_TARGET_KEY_SEP = '::'

/**
 * Encodes a complete non-secret Desktop target descriptor key so historical destinations
 * differing in endpoint, credential mode, or token limits never collide with modified live connections.
 */
export function encodeDesktopTargetDescriptorKey(target: {
  id: string
  provider?: string
  model?: string
  baseUrl?: string
  credential?: string
  contextTokens?: number
  maxTokens?: number
}): string {
  const base = target.model ? `${target.id}${DESKTOP_TARGET_KEY_SEP}${target.model}` : target.id
  if (
    typeof target.provider === 'string' &&
    typeof target.baseUrl === 'string' &&
    typeof target.credential === 'string' &&
    typeof target.contextTokens === 'number' &&
    typeof target.maxTokens === 'number'
  ) {
    return [
      target.id,
      target.model ?? '',
      target.provider,
      target.baseUrl,
      target.credential,
      String(target.contextTokens),
      String(target.maxTokens),
    ].join(DESKTOP_TARGET_KEY_SEP)
  }
  return base
}

/** Encodes a model-specific Desktop target key (`<connectionId>::<modelId>`). */
export function encodeDesktopTargetKey(connectionId: string, modelId: string): string {
  return modelId ? `${connectionId}${DESKTOP_TARGET_KEY_SEP}${modelId}` : connectionId
}

/** Decodes a full 7-part descriptor key, `<connectionId>::<modelId>`, or `<uuid>:<modelId>`. */
export function decodeDesktopTargetKey(
  key: string | null | undefined,
): {
  connectionId: string
  modelId: string
  fullDescriptor?: {
    provider: string
    baseUrl: string
    credential: string
    contextTokens: number
    maxTokens: number
  }
} | null {
  if (!key) return null
  if (key.includes(DESKTOP_TARGET_KEY_SEP)) {
    const parts = key.split(DESKTOP_TARGET_KEY_SEP)
    if (parts.length === 7 && parts[0] && parts[1]) {
      const contextTokens = Number(parts[5])
      const maxTokens = Number(parts[6])
      if (Number.isFinite(contextTokens) && Number.isFinite(maxTokens)) {
        return {
          connectionId: parts[0],
          modelId: parts[1],
          fullDescriptor: {
            provider: parts[2]!,
            baseUrl: parts[3]!,
            credential: parts[4]!,
            contextTokens,
            maxTokens,
          },
        }
      }
    }
    const sep = key.indexOf(DESKTOP_TARGET_KEY_SEP)
    if (sep > 0 && sep + DESKTOP_TARGET_KEY_SEP.length < key.length) {
      return {
        connectionId: key.slice(0, sep),
        modelId: key.slice(sep + DESKTOP_TARGET_KEY_SEP.length),
      }
    }
  }
  const colon = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i.exec(key)
  if (colon) {
    return { connectionId: colon[1]!.toLowerCase(), modelId: colon[2]! }
  }
  return null
}

function collectWorkspaceTargets(workspace: DesktopWorkspaceModelSource): Target[] {
  const byKey = new Map<string, Target>()
  const add = (target: Target | null | undefined) => {
    if (!target || target.credential === 'forgotten' || !target.model) return
    const key = encodeDesktopTargetDescriptorKey(target)
    if (!byKey.has(key)) byKey.set(key, target)
  }
  add(workspace.roles.fields)
  add(workspace.roles.reasoning)
  add(workspace.roles.extract)
  add(workspace.roles.chat)
  add(workspace.roles.schema)
  for (const conn of workspace.connections) add(conn)
  return [...byKey.values()]
}

/**
 * Resolves a full descriptor key, `<id>::<model>` key, or legacy bare connection ID against workspace targets.
 * A full descriptor key NEVER silently falls back to a modified live connection with a different endpoint,
 * credential mode, or token limit.
 */
export function resolveDesktopTarget(
  workspace: DesktopWorkspaceModelSource | null | undefined,
  key: string | null | undefined,
): Target | undefined {
  if (!workspace || !key) return undefined
  const candidates = collectWorkspaceTargets(workspace)
  const exactFull = candidates.find(t => encodeDesktopTargetDescriptorKey(t) === key)
  if (exactFull) return exactFull
  const decoded = decodeDesktopTargetKey(key)
  if (decoded?.fullDescriptor) {
    const fd = decoded.fullDescriptor
    return candidates.find(
      t =>
        t.id === decoded.connectionId &&
        t.model === decoded.modelId &&
        t.provider === fd.provider &&
        sameCompatBaseUrl(fd.provider, t.baseUrl, fd.baseUrl) &&
        t.credential === fd.credential &&
        t.contextTokens === fd.contextTokens &&
        t.maxTokens === fd.maxTokens,
    )
  }
  if (decoded) {
    return candidates.find(t => t.id === decoded.connectionId && t.model === decoded.modelId)
  }
  return candidates.find(t => t.id === key) ?? workspace.connections.find(t => t.id === key)
}

/**
 * Builds Studio's `ExtractionModelListing` from Desktop's active configured targets using full
 * non-secret destination descriptor keys so `DurableInputs` distinguishes historical vs modified endpoints/limits.
 */
export function buildDesktopExtractionModelListing(
  workspace: DesktopWorkspaceModelSource | null | undefined,
): ExtractionModelListing | null {
  if (!workspace) return null
  const targets = collectWorkspaceTargets(workspace)
  if (targets.length === 0) return null
  const missing = new Set(workspace.sessionMissing ?? [])
  const codexUsable = isCodexRuntimeUsable(workspace.codexRuntime)
  const models: ExtractionModelListing['models'] = targets.map((conn: Target) => {
    const serving = !missing.has(conn.id) && (conn.provider !== 'codex-cli' || codexUsable)
    const accountLabel = formatConnectionIdentity(
      conn.id,
      workspace.connectionRecords,
      (conn as Target & { name?: string }).name,
    )
    return {
      key: encodeDesktopTargetDescriptorKey(conn),
      repo: `${accountLabel ? `${accountLabel} · ` : ''}${conn.model} · ${providers[conn.provider]} (${conn.baseUrl})`,
      roles: ['fields', 'reasoning'],
      reachable: serving,
      serving,
    }
  })
  const defaultFields = workspace.roles.fields
    ?? effectiveRoleTarget(workspace as DesktopWorkspaceState, 'extract')
    ?? targets[0]!
  const defaultReasoning = workspace.roles.reasoning ?? defaultFields
  return {
    defaults: {
      fields: encodeDesktopTargetDescriptorKey(defaultFields),
      reasoning: encodeDesktopTargetDescriptorKey(defaultReasoning),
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
        const workspace = options?.getWorkspace?.()
        let target: Target | undefined
        if (body.targetId !== undefined) {
          target = resolveDesktopTarget(workspace, body.targetId)
          if (!target) throw toDesktopError('connection_changed')
        }
        let reasoningTarget: Target | null | undefined
        if (body.reasoningTargetId === null) {
          reasoningTarget = null
        } else if (body.reasoningTargetId !== undefined && body.reasoningTargetId !== '') {
          const resolved = resolveDesktopTarget(workspace, body.reasoningTargetId)
          if (!resolved) throw toDesktopError('connection_changed')
          reasoningTarget = resolved
        }
        // On settings-only edits (or when explicit targets were resolved above), clear `method.models`
        // so workspace.ts never overwrites an untouched `reasoningTarget` from a stale model summary.
        const sanitizedMethod =
          body.method && typeof body.method === 'object' && !Array.isArray(body.method) && 'models' in body.method
            ? { ...(body.method as Record<string, unknown>), models: null }
            : body.method
        await invoke('durableSaveSelection', {
          id: extractionId,
          expectedVersion: body.expectedVersion,
          ...(body.expectedControlVersion !== undefined
            ? { expectedControlVersion: body.expectedControlVersion }
            : {}),
          schemaRevisionId: body.schemaRevisionId,
          ...(sanitizedMethod !== undefined ? { method: sanitizedMethod } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(reasoningTarget !== undefined ? { reasoningTarget } : {}),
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

    getTargetLimits(targetId, reasoningTargetId) {
      const workspace = options?.getWorkspace?.()
      if (!workspace) return null
      const targets = collectWorkspaceTargets(workspace)
      if (targets.length === 0 && workspace.connections.length === 0) return null
      const limitsFor = (key: string | null | undefined): { contextTokens: number; maxTokens: number } | null => {
        if (!key) return null
        const resolved = resolveDesktopTarget(workspace, key)
        if (resolved) return { contextTokens: resolved.contextTokens, maxTokens: resolved.maxTokens }
        // Preserve historical limits encoded inside a full descriptor key when live connection changed!
        const decoded = decodeDesktopTargetKey(key)
        if (decoded?.fullDescriptor) {
          return {
            contextTokens: decoded.fullDescriptor.contextTokens,
            maxTokens: decoded.fullDescriptor.maxTokens,
          }
        }
        return null
      }
      const defaultFields = workspace.roles.fields ?? effectiveRoleTarget(workspace as DesktopWorkspaceState, 'extract') ?? targets[0] ?? workspace.connections[0]
      const fieldsLimits = targetId
        ? limitsFor(targetId)
        : (defaultFields ? { contextTokens: defaultFields.contextTokens, maxTokens: defaultFields.maxTokens } : null)
      const reasoningLimits =
        reasoningTargetId !== undefined
          ? limitsFor(reasoningTargetId)
          : (!targetId && workspace.roles.reasoning
              ? { contextTokens: workspace.roles.reasoning.contextTokens, maxTokens: workspace.roles.reasoning.maxTokens }
              : null)
      if (!fieldsLimits && !reasoningLimits) return null
      if (fieldsLimits && reasoningLimits) {
        return {
          contextTokens: Math.min(fieldsLimits.contextTokens, reasoningLimits.contextTokens),
          maxTokens: Math.min(fieldsLimits.maxTokens, reasoningLimits.maxTokens),
        }
      }
      return fieldsLimits ?? reasoningLimits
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
