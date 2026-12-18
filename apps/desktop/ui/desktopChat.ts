import { generatedTemplate } from '../src/generated-template.ts'
import {
  isRecord,
  type FieldNote,
  type RecordScope,
  type SavedSchemaDefinition,
} from 'extraction/schema'
import { modelOperationListingSchema } from '../../studio/shared/modelOperation.contract'
import { projectChatEntrySchema, type ProjectChatEntry } from '../../studio/shared/projectChat.contract'
import {
  proposedCorrectionSchema,
  resultCorrectionProposalSchema,
  type ResultCorrectionProposal,
} from '../../studio/shared/resultCorrection.contract'
import { schemaChatReplySchema, type SchemaChatReply } from '../../studio/shared/schemaChat.contract'
import { schemaEditResponseSchema, type SchemaEditResponse } from '../../studio/shared/schemaEdit.contract'
import { IMPORT_LIMITS, type ImportColumn } from '../../studio/shared/schemaImport'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract'
import type { PreviewWorkbook } from '../../studio/src/SchemaImport'
import type { ProjectChatTransport } from '../../studio/src/projectChat'
import type { ResultCorrectionsTransport } from '../../studio/src/useResultCorrections'
import type { SchemaChatTransport } from '../../studio/src/useSchemaChat'
import type { Target } from '../src/connections.ts'
import type { Decision, Page } from '../src/reviews.ts'
import type { DesktopInvoke } from './desktopSchema.ts'
import { call, sanitizeForIpc } from './native.ts'
import { errorCodeOf, explainDesktopError } from './session.ts'

export function makeAbortError(): Error {
  return typeof DOMException !== 'undefined'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' })
}

export function isCancelledError(reason: unknown): boolean {
  if (reason instanceof Error && reason.name === 'AbortError') return true
  return errorCodeOf(reason) === 'cancelled'
}

/**
 * Runs a Desktop IPC model operation identified by `operationId` and links `signal` abort
 * to `cancelOperation`, mapping both local abort and backend `'cancelled'` rejections to `AbortError`
 * so Studio's Stop controls recover messages cleanly without surfacing spurious error banners.
 */
export async function runCancellableOperation<T>(
  invoke: DesktopInvoke,
  operationId: string,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw makeAbortError()
  let onAbort: (() => void) | undefined
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          void invoke<void>('cancelOperation', { operationId }).catch(() => {})
          reject(makeAbortError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    : null
  const work = run().catch((reason) => {
    if (isCancelledError(reason)) throw makeAbortError()
    const code = errorCodeOf(reason)
    throw Object.assign(new Error(explainDesktopError(reason)), { code })
  })
  try {
    return abortPromise ? await Promise.race([work, abortPromise]) : await work
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/** Normalizes entries returned by `listProjectChat` (accepting `{ id, entry }`, `{ projectChatEntryId, entry }`, or bare `ProjectChatEntry`). */
export function normalizeProjectChatList(raw: unknown): { id: string; entry: ProjectChatEntry }[] {
  if (!Array.isArray(raw)) return []
  const items: { id: string; entry: ProjectChatEntry }[] = []
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index]
    if (!isRecord(item)) continue
    const candidate = 'entry' in item && isRecord(item.entry) ? item.entry : item
    const parsed = projectChatEntrySchema.safeParse(candidate)
    if (!parsed.success) continue
    const id = typeof item.projectChatEntryId === 'string'
      ? item.projectChatEntryId
      : typeof item.id === 'string'
        ? item.id
        : `stored-${index}`
    items.push({ id, entry: parsed.data })
  }
  return items
}

export function desktopProjectChatTransport(invoke: DesktopInvoke = call): ProjectChatTransport {
  return {
    async list(projectId, signal) {
      if (signal.aborted) throw makeAbortError()
      const raw = await invoke<unknown[]>('listProjectChat', { projectId })
      if (signal.aborted) throw makeAbortError()
      return normalizeProjectChatList(raw)
    },
    async append(projectId, entries) {
      if (entries.length === 0) return
      if (entries.length === 1) {
        const { id, entry } = entries[0]!
        try {
          await invoke<unknown>('appendProjectChat', sanitizeForIpc({ projectId, id, entry }))
        } catch (reason) {
          const code = errorCodeOf(reason)
          throw Object.assign(new Error(explainDesktopError(reason)), { code, rejectedId: id })
        }
        return
      }
      try {
        await invoke<unknown>('appendProjectChat', sanitizeForIpc({
          projectId,
          items: entries.map(({ id, entry }) => ({ id, entry })),
        }))
      } catch (reason) {
        const code = errorCodeOf(reason)
        throw Object.assign(new Error(explainDesktopError(reason)), { code })
      }
    },
    async remove(projectId, entryId) {
      await invoke<void>('removeProjectChatEntry', { projectId, entryId })
    },
    async updateProposal(projectId, entryId, status) {
      await invoke<unknown>('updateProjectChatProposal', { projectId, entryId, status })
    },
    async clear(projectId) {
      await invoke<void>('clearProjectChat', { projectId })
    },
  }
}

/**
 * Collects participating connection credential generations for the given targets so the backend
 * can reject operations if an external keychain change or concurrent Apply rotated any target's
 * credential while autosave or preflight ran (P4R8-1).
 */
export function collectExpectedCredentialGenerations(
  targets: readonly (Target | null | undefined)[],
  generations: Readonly<Record<string, number>> | null | undefined,
): Record<string, number> | undefined {
  if (!generations) return undefined
  const expected: Record<string, number> = {}
  let count = 0
  for (const target of targets) {
    const id = target?.id
    if (!id || Object.hasOwn(expected, id)) continue
    const gen = generations[id]
    if (typeof gen === 'number' && Number.isInteger(gen) && gen >= 0) {
      expected[id] = gen
      count += 1
    }
  }
  return count > 0 ? expected : undefined
}

export function desktopSchemaChatTransport(options: {
  projectId: string
  recoverySourceRevisionId?: string
  recoveryEnabled?: boolean
  getCurrentSchema: () => SavedSchemaDefinition | null
  hasExtraction: () => boolean
  getChatTarget?: () => Target | null | undefined
  getSchemaTarget?: () => Target | null | undefined
  getExtractTarget?: () => Target | null | undefined
  getReasoningTarget?: () => Target | null | undefined
  getCredentialGenerations?: () => Readonly<Record<string, number>> | null | undefined
  projectChat?: ProjectChatTransport
  invoke?: DesktopInvoke
}): SchemaChatTransport {
  const invoke = options.invoke ?? call
  const hasTargetGetters = Boolean(
    options.getChatTarget ||
    options.getSchemaTarget ||
    options.getExtractTarget ||
    options.getReasoningTarget ||
    options.getCredentialGenerations,
  )
  return {
    disableRecovery: !options.recoverySourceRevisionId || options.recoveryEnabled === false,
    ...(options.recoverySourceRevisionId ? {
      modelOperations: {
        async list(scope, signal) {
          if (scope.projectContextId !== options.projectId || signal?.aborted) return []
          const result = await invoke('listModelOperations', {
            projectId: options.projectId,
            sourceRevisionId: options.recoverySourceRevisionId,
            extractionSchemaId: scope.extractionSchemaId,
          })
          return modelOperationListingSchema.parse(result).operations
        },
        async remove(workflowId) {
          await invoke('deleteModelOperation', {
            projectId: options.projectId, sourceRevisionId: options.recoverySourceRevisionId, workflowId,
          })
        },
      },
    } : {}),
    projectChat: options.projectChat ?? desktopProjectChatTransport(invoke),
    ...(hasTargetGetters
      ? {
          captureTargets: () => {
            const chat = options.getChatTarget ? (options.getChatTarget() ?? null) : undefined
            const schema = options.getSchemaTarget ? (options.getSchemaTarget() ?? null) : undefined
            const extract = options.getExtractTarget ? (options.getExtractTarget() ?? null) : undefined
            const reasoning = options.getReasoningTarget ? (options.getReasoningTarget() ?? null) : undefined
            const credentialGenerations = collectExpectedCredentialGenerations(
              [chat, schema, extract, reasoning],
              options.getCredentialGenerations?.(),
            )
            return {
              ...(chat !== undefined ? { chat } : {}),
              ...(schema !== undefined ? { schema } : {}),
              ...(extract !== undefined ? { extract } : {}),
              ...(reasoning !== undefined ? { reasoning } : {}),
              ...(credentialGenerations ? { credentialGenerations } : {}),
            }
          },
        }
      : {}),
    async chat(context, message, signal, operationId, history, offer, capturedTargets) {
      const currentSchema = options.getCurrentSchema()
      const captured = capturedTargets as
        | {
            chat?: Target | null
            schema?: Target | null
            extract?: Target | null
            reasoning?: Target | null
            credentialGenerations?: Record<string, number>
          }
        | undefined
      const expectedTarget = captured !== undefined
        ? captured.chat
        : (options.getChatTarget ? (options.getChatTarget() ?? null) : undefined)
      const expectedSchemaTarget = captured !== undefined
        ? captured.schema
        : (options.getSchemaTarget ? (options.getSchemaTarget() ?? null) : undefined)
      const expectedExtractTarget = captured !== undefined
        ? captured.extract
        : (options.getExtractTarget ? (options.getExtractTarget() ?? null) : undefined)
      const expectedReasoningTarget = captured !== undefined
        ? captured.reasoning
        : (options.getReasoningTarget ? (options.getReasoningTarget() ?? null) : undefined)
      const expectedCredentialGenerations = collectExpectedCredentialGenerations(
        [expectedTarget, expectedSchemaTarget, expectedExtractTarget, expectedReasoningTarget],
        captured !== undefined ? captured.credentialGenerations : options.getCredentialGenerations?.(),
      )
      const raw = await runCancellableOperation(invoke, operationId, signal, () =>
        invoke<unknown>('schemaChat', {
          projectId: context.projectContextId || options.projectId,
          message,
          history,
          activeSourceRevisionId: context.sourceRepresentationRevisionId,
          ...(currentSchema ? { currentSchema } : {}),
          hasExtraction: options.hasExtraction(),
          ...(offer ? { offer } : {}),
          ...(expectedTarget !== undefined ? { expectedTarget } : {}),
          ...(expectedSchemaTarget !== undefined ? { expectedSchemaTarget } : {}),
          ...(expectedExtractTarget !== undefined ? { expectedExtractTarget } : {}),
          ...(expectedReasoningTarget !== undefined ? { expectedReasoningTarget } : {}),
          ...(expectedCredentialGenerations ? { expectedCredentialGenerations } : {}),
          operationId,
        }),
      )
      return schemaChatReplySchema.parse(raw) as SchemaChatReply
    },
    async edit(context, instruction, signal, operationId, history, offer, direct, where, editToken, capturedTargets) {
      const currentSchema = options.getCurrentSchema()
      if (!currentSchema) throw new Error('No template is open to edit.')
      const captured = capturedTargets as
        | {
            chat?: Target | null
            schema?: Target | null
            extract?: Target | null
            reasoning?: Target | null
            credentialGenerations?: Record<string, number>
          }
        | undefined
      const expectedTarget = !direct
        ? (captured !== undefined
            ? captured.chat
            : (options.getChatTarget ? (options.getChatTarget() ?? null) : undefined))
        : undefined
      const expectedSchemaTarget = captured !== undefined
        ? captured.schema
        : (options.getSchemaTarget ? (options.getSchemaTarget() ?? null) : undefined)
      const expectedExtractTarget = !direct
        ? (captured !== undefined
            ? captured.extract
            : (options.getExtractTarget ? (options.getExtractTarget() ?? null) : undefined))
        : undefined
      const expectedReasoningTarget = !direct
        ? (captured !== undefined
            ? captured.reasoning
            : (options.getReasoningTarget ? (options.getReasoningTarget() ?? null) : undefined))
        : undefined
      const expectedCredentialGenerations = collectExpectedCredentialGenerations(
        direct
          ? [expectedSchemaTarget]
          : [expectedTarget, expectedSchemaTarget, expectedExtractTarget, expectedReasoningTarget],
        captured !== undefined ? captured.credentialGenerations : options.getCredentialGenerations?.(),
      )
      const raw = await runCancellableOperation(invoke, operationId, signal, () =>
        invoke<unknown>('editSchema', {
          projectId: context.projectContextId || options.projectId,
          instruction,
          currentSchema,
          ...(context.schemaRevisionId ? { baseRevisionId: context.schemaRevisionId } : {}),
          history,
          ...(context.sourceRepresentationRevisionId
            ? { activeSourceRevisionId: context.sourceRepresentationRevisionId }
            : {}),
          ...(offer ? { offer } : {}),
          direct: Boolean(direct),
          ...(where ? { where } : {}),
          ...(editToken ? { editToken } : {}),
          ...(expectedTarget !== undefined ? { expectedTarget } : {}),
          ...(expectedSchemaTarget !== undefined ? { expectedSchemaTarget } : {}),
          ...(expectedExtractTarget !== undefined ? { expectedExtractTarget } : {}),
          ...(expectedReasoningTarget !== undefined ? { expectedReasoningTarget } : {}),
          ...(expectedCredentialGenerations ? { expectedCredentialGenerations } : {}),
          operationId,
        }),
      )
      return schemaEditResponseSchema.parse(raw) as SchemaEditResponse
    },
    async cancelOperation(operationId) {
      await invoke<void>('cancelOperation', { operationId })
    },
  }
}

/** Normalizes either Studio's `ResultCorrectionProposal` or a `{ changes, answer, misfitTemplateChange }` shape. */
export function normalizeResultCorrectionProposal(
  raw: unknown,
  fallbackTarget: { extractionId: string; snapshotVersion: number | null },
): ResultCorrectionProposal {
  const direct = resultCorrectionProposalSchema.safeParse(raw)
  if (direct.success) return direct.data
  if (!isRecord(raw)) throw new Error('The model returned an unexpected response format.')
  const rawList = Array.isArray(raw.corrections)
    ? raw.corrections
    : Array.isArray(raw.changes)
      ? raw.changes
      : []
  const corrections = rawList.flatMap(item => {
    const parsed = proposedCorrectionSchema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
  const reply = typeof raw.reply === 'string'
    ? raw.reply
    : typeof raw.answer === 'string'
      ? raw.answer
      : null
  const dropped = Array.isArray(raw.dropped) ? raw.dropped.filter((x): x is string => typeof x === 'string') : []
  const templateChange = typeof raw.templateChange === 'string'
    ? raw.templateChange
    : typeof raw.misfitTemplateChange === 'string'
      ? raw.misfitTemplateChange
      : null
  const rerun = typeof raw.rerun === 'string' ? raw.rerun : null
  const editToken = typeof raw.editToken === 'string' && raw.editToken ? raw.editToken : undefined
  const extractionId = typeof raw.extractionId === 'string' && raw.extractionId ? raw.extractionId : fallbackTarget.extractionId
  const snapshotVersion = typeof raw.snapshotVersion === 'number' && raw.snapshotVersion > 0
    ? raw.snapshotVersion
    : (fallbackTarget.snapshotVersion ?? 1)
  return {
    extractionId,
    snapshotVersion,
    corrections,
    reply,
    dropped,
    templateChange,
    rerun,
    ...(editToken !== undefined ? { editToken } : {}),
  }
}

export function desktopResultCorrectionsTransport(options: {
  projectId: string
  getChatTarget?: () => Target | null | undefined
  getSchemaTarget?: () => Target | null | undefined
  getCredentialGenerations?: () => Readonly<Record<string, number>> | null | undefined
  invoke?: DesktopInvoke
}): ResultCorrectionsTransport {
  const invoke = options.invoke ?? call
  return {
    async propose(target, message, signal, operationId, history, view, correctionToken) {
      const expectedTarget = options.getChatTarget ? (options.getChatTarget() ?? null) : undefined
      const expectedSchemaTarget = options.getSchemaTarget ? (options.getSchemaTarget() ?? null) : undefined
      const expectedCredentialGenerations = collectExpectedCredentialGenerations(
        [expectedTarget, expectedSchemaTarget],
        options.getCredentialGenerations?.(),
      )
      const raw = await runCancellableOperation(invoke, operationId, signal, () =>
        invoke<unknown>('proposeCorrections', {
          projectId: options.projectId,
          extractionId: target.extractionId,
          ...(target.snapshotVersion != null ? { snapshotVersion: target.snapshotVersion } : {}),
          instruction: message,
          history,
          ...(view ? { view } : {}),
          ...(correctionToken ? { correctionToken } : {}),
          ...(expectedTarget !== undefined ? { expectedTarget } : {}),
          ...(expectedSchemaTarget !== undefined ? { expectedSchemaTarget } : {}),
          ...(expectedCredentialGenerations ? { expectedCredentialGenerations } : {}),
          operationId,
        }),
      )
      return normalizeResultCorrectionProposal(raw, target)
    },
    async saveValue(proposal, correction) {
      // Desktop Reviews.decide checks monotonic project-wide revision; read current page and verify
      // the target value's own revision (including PENDING Undo rows in `decisionRevisions`) before
      // committing so multi-correction batches succeed cleanly without overwriting newer decisions.
      const page = await invoke<Page & { decisionRevisions?: Record<string, number> }>('review', {
        id: proposal.extractionId,
        version: proposal.snapshotVersion,
      })
      const targetValue = page.values.find(value => value.id === correction.valueId)
      if (!targetValue) throw new Error('Value is no longer present in this snapshot.')
      const projectedRevision =
        targetValue.correction && typeof targetValue.correction === 'object' && 'revision' in targetValue.correction && typeof targetValue.correction.revision === 'number'
          ? targetValue.correction.revision
          : 0
      const historicalRevision =
        targetValue.historicalCorrection && typeof targetValue.historicalCorrection === 'object' && 'revision' in targetValue.historicalCorrection && typeof targetValue.historicalCorrection.revision === 'number'
          ? targetValue.historicalCorrection.revision
          : 0
      const hasDecisionRevisions = page.decisionRevisions !== undefined
      const recordedDecisionRevision =
        hasDecisionRevisions && typeof page.decisionRevisions![correction.valueId] === 'number'
          ? page.decisionRevisions![correction.valueId]!
          : 0
      const currentValueRevision = Math.max(projectedRevision, historicalRevision, recordedDecisionRevision)
      const wasUndoneWithoutMap =
        !hasDecisionRevisions && correction.expectedRevision > 0 && projectedRevision === 0 && historicalRevision === 0
      if (currentValueRevision > correction.expectedRevision || wasUndoneWithoutMap) {
        throw new Error('Another view saved a newer correction.')
      }
      const decision: Decision = correction.action === 'EDITED'
        ? { action: 'EDITED', value: correction.value }
        : { action: 'REJECTED' }
      try {
        await invoke<Page>('decide', {
          id: proposal.extractionId,
          version: page.version,
          revision: page.revision,
          valueId: correction.valueId,
          decision,
        })
      } catch (reason) {
        throw new Error(explainDesktopError(reason))
      }
    },
    async cancel(operationId) {
      await invoke<void>('cancelOperation', { operationId })
    },
  }
}

/** Encodes binary workbook bytes to base64 in safe chunks (up to 5 MiB without stack overflow). */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

export function desktopPreviewWorkbook(invoke: DesktopInvoke = call): PreviewWorkbook {
  return async (file, worksheet, headerRow, signal) => {
    if (signal.aborted) throw makeAbortError()
    if (file.size > IMPORT_LIMITS.compressed || !/\.xlsx$/i.test(file.name)) {
      throw new Error('Choose an .xlsx workbook of at most 5 MiB.')
    }
    const buffer = await file.arrayBuffer()
    if (signal.aborted) throw makeAbortError()
    const base64 = bytesToBase64(new Uint8Array(buffer))
    try {
      const result = await invoke<{ worksheets: string[]; columns: ImportColumn[] }>('previewSchemaImport', {
        filename: file.name,
        base64,
        worksheet,
        headerRow,
      })
      if (signal.aborted) throw makeAbortError()
      return result
    } catch (reason) {
      if (isCancelledError(reason)) throw makeAbortError()
      throw new Error(explainDesktopError(reason))
    }
  }
}

export type DesktopGenerateSchemaResult = {
  template: Record<string, unknown>
  fieldDescriptions: FieldNote[]
  sourceCoverage: SourceCoverage | null
  summary: string
  target?: Target
}

/**
 * Calls Desktop's PDF-grounded `generateSchema` IPC with `operationId` + `AbortSignal` cancellation
 * and converts the returned `SavedSchemaDefinition` into Studio's `{ template, fieldDescriptions, sourceCoverage }`.
 */
export async function desktopGenerateSchema(
  params: {
    projectId: string
    sourceRevisionIds: readonly string[]
    instructions?: string
    extractionSchemaId?: string
    baseRevisionId?: string
    recordScope?: RecordScope | null
    generateToken?: string
    expectedTarget?: Target | null
    expectedCredentialGenerations?: Record<string, number>
    operationId: string
    signal?: AbortSignal
  },
  invoke: DesktopInvoke = call,
): Promise<DesktopGenerateSchemaResult> {
  const raw = await runCancellableOperation(invoke, params.operationId, params.signal, () =>
    invoke<{
      definition?: SavedSchemaDefinition
      template?: Record<string, unknown>
      fieldDescriptions?: FieldNote[]
      summary?: string
      sourceCoverage?: SourceCoverage | null
      target?: Target
    }>('generateSchema', {
      projectId: params.projectId,
      sourceRevisionIds: [...params.sourceRevisionIds],
      ...(params.instructions?.trim() ? { instructions: params.instructions.trim() } : {}),
      ...(params.extractionSchemaId ? { extractionSchemaId: params.extractionSchemaId } : {}),
      ...(params.baseRevisionId ? { baseRevisionId: params.baseRevisionId } : {}),
      ...(params.recordScope ? { recordScope: params.recordScope } : {}),
      ...(params.generateToken ? { generateToken: params.generateToken } : {}),
      ...(params.expectedTarget !== undefined ? { expectedTarget: params.expectedTarget } : {}),
      ...(params.expectedCredentialGenerations && Object.keys(params.expectedCredentialGenerations).length > 0
        ? { expectedCredentialGenerations: params.expectedCredentialGenerations }
        : {}),
      operationId: params.operationId,
    }),
  )

  let template: Record<string, unknown>
  let fieldDescriptions: FieldNote[]
  if (raw.definition) {
    const generated = generatedTemplate(raw.definition)
    template = generated.template
    fieldDescriptions = generated.fieldDescriptions
  } else if (raw.template && isRecord(raw.template)) {
    template = raw.template
    fieldDescriptions = Array.isArray(raw.fieldDescriptions) ? raw.fieldDescriptions : []
  } else {
    throw new Error(explainDesktopError('invalid_model_output'))
  }

  let sourceCoverage = raw.sourceCoverage ?? null
  if (
    sourceCoverage &&
    sourceCoverage.complete === false &&
    !sourceCoverage.sourceRepresentationRevisionId &&
    params.sourceRevisionIds.length === 1
  ) {
    sourceCoverage = { ...sourceCoverage, sourceRepresentationRevisionId: params.sourceRevisionIds[0] }
  }

  return {
    template,
    fieldDescriptions,
    sourceCoverage,
    summary: raw.summary ?? 'Generated template',
    target: raw.target,
  }
}
