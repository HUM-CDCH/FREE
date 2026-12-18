import type { SchemaEditorSnapshot } from './currentSchemaRevision'

/** Returns why the active template cannot be generated/regenerated right now (enforces ADR 0038 scope choice). */
export function computeGenerateAvailability(options: {
  schemaSnap: SchemaEditorSnapshot
  hasSchemaTarget: boolean
  chatBusy: boolean
  requiresRecordScope?: boolean
}): {
  disabled: boolean
  reason: string | null
} {
  const { schemaSnap, hasSchemaTarget, chatBusy } = options
  const reason = !hasSchemaTarget
    ? 'configure a model first'
    : options.requiresRecordScope !== false && schemaSnap.recordScope === null
      ? 'choose one record or many in the chat first'
      : schemaSnap.useBlockedReason ?? (chatBusy ? 'wait for the reply' : null)
  return { disabled: reason !== null, reason }
}

/** A confirmation always belongs to the revision that opened it, even if a save
 * finishes while the researcher is reading the dialog. */
export type PinnedApprovalTarget = {
  extractionSchemaId: string | null
  revisionId: string
  reapproval: boolean
  pendingExtractionCount: number
  sourceJobRevisionId: string | null
}

export function createPinnedApprovalTarget(options: {
  extractionSchemaId: string | null
  revisionId: string | null
  reapproval: boolean
  pendingExtractionCount: number
  sourceJobRevisionId?: string | null
}): PinnedApprovalTarget | null {
  const targetRevisionId = options.sourceJobRevisionId ?? options.revisionId
  if (!targetRevisionId) return null
  if (options.sourceJobRevisionId && options.revisionId && options.sourceJobRevisionId !== options.revisionId) {
    return null
  }
  return {
    extractionSchemaId: options.extractionSchemaId,
    revisionId: targetRevisionId,
    reapproval: options.reapproval,
    pendingExtractionCount: options.pendingExtractionCount,
    sourceJobRevisionId: options.sourceJobRevisionId ?? null,
  }
}
