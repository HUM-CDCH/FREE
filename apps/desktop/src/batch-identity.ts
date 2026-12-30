import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { isRecord } from 'extraction/schema'
import { canonicalizeStoredBaseUrlForCompat } from './provider-url.ts'
import { fingerprint } from './queue.ts'

export type BatchTargetDigestIdentity = {
  id: string
  provider: string
  model: string
  baseUrl: string
  credential: string
  contextTokens?: number
  maxTokens?: number
}

function batchTargetDigestPart(t: BatchTargetDigestIdentity) {
  const provider = t.provider === 'codex' ? 'codex-cli' : t.provider
  const baseUrl = canonicalizeStoredBaseUrlForCompat(provider, t.baseUrl) ?? t.baseUrl
  return {
    id: t.id,
    provider,
    model: t.model,
    baseUrl,
    credential: t.credential,
    ...(typeof t.contextTokens === 'number' ? { contextTokens: t.contextTokens } : {}),
    ...(typeof t.maxTokens === 'number' ? { maxTokens: t.maxTokens } : {}),
  }
}

export function computeBatchSelectionDigest(params: {
  projectId: string
  schemaRevisionId: string
  strategy: 'ARTICLE' | 'CATALOG'
  sourceRevisionIds: readonly string[]
  options: unknown
  targetId: string
  target?: BatchTargetDigestIdentity
  reasoningTarget?: BatchTargetDigestIdentity | null
  reasoningTargetId?: string | null
  reasoningModel?: string | null
  startPage: number | null
  catalogConcurrency: number
}): string {
  return fingerprint({
    projectId: params.projectId,
    schemaRevisionId: params.schemaRevisionId,
    strategy: params.strategy,
    sourceRevisionIds: [...params.sourceRevisionIds].sort(),
    options: params.options,
    targetId: params.targetId,
    ...(params.target ? { target: batchTargetDigestPart(params.target) } : {}),
    ...(params.reasoningTarget
      ? { reasoningTarget: batchTargetDigestPart(params.reasoningTarget) }
      : params.reasoningTargetId
        ? { reasoningTargetId: params.reasoningTargetId, reasoningModel: params.reasoningModel ?? null }
        : {}),
    startPage: params.startPage,
    catalogConcurrency: params.catalogConcurrency,
  })
}

function rawBatchTargetPart(raw: unknown, normalizeProvider: boolean) {
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.provider !== 'string' ||
    typeof raw.model !== 'string' ||
    typeof raw.baseUrl !== 'string' ||
    typeof raw.credential !== 'string'
  ) {
    return undefined
  }
  return {
    id: raw.id,
    provider: normalizeProvider && raw.provider === 'codex' ? 'codex-cli' : raw.provider,
    model: raw.model,
    baseUrl: raw.baseUrl,
    credential: raw.credential,
    ...(typeof raw.contextTokens === 'number' ? { contextTokens: raw.contextTokens } : {}),
    ...(typeof raw.maxTokens === 'number' ? { maxTokens: raw.maxTokens } : {}),
  }
}

type Pins = Pick<Parameters<typeof computeBatchSelectionDigest>[0],
  'projectId' | 'schemaRevisionId' | 'strategy' | 'sourceRevisionIds' | 'options' | 'startPage' | 'catalogConcurrency'>

/** Older archives serialized unnormalized providers and URLs, or only the
 * reasoning model's identity. Preserve those formats for existing selections. */
export function* legacyBatchDigests(pins: Pins, fields: unknown, reasoning: unknown) {
  for (const normalizeProvider of [false, true]) {
    const target = rawBatchTargetPart(fields, normalizeProvider)
    if (!target) continue
    const candidate = rawBatchTargetPart(reasoning, normalizeProvider)
    const distinct = candidate && !isDeepStrictEqual(candidate, target) ? candidate : undefined
    yield fingerprint({
      ...pins, sourceRevisionIds: [...pins.sourceRevisionIds].sort(), targetId: target.id, target,
      ...(distinct ? { reasoningTarget: distinct } : {}),
    })
    if (distinct) {
      yield computeBatchSelectionDigest({
        ...pins, targetId: target.id, reasoningTargetId: distinct.id, reasoningModel: distinct.model,
      })
    }
  }
}

/** Before the document cascades away, validate the original batch identity
 * and index the surviving set in the same transaction. The original requests,
 * selections and checkpoints stay unchanged and replay still verifies them. */
export function reindexSurvivingBatches(db: DatabaseSync, projectId: string, documentId: string) {
  const batches = db.prepare(`SELECT b.id, b.schemaRevisionId, b.strategy, b.selectionDigest
    FROM batch_extraction b JOIN batch_extraction_member m ON m.batchId=b.id
    WHERE b.projectId=? AND m.sourceDocumentId=?`).all(projectId, documentId)
  if (!batches.length) return
  const members = db.prepare(`SELECT sourceDocumentId, sourceRevisionId, extractionId
    FROM batch_extraction_member WHERE batchId=? ORDER BY ordinal`)
  const original = db.prepare(`SELECT inputs FROM selection WHERE job=? ORDER BY ordinal LIMIT 1`)
  const update = db.prepare('UPDATE batch_extraction SET selectionDigest=? WHERE id=?')
  for (const batch of batches) {
    const all = members.all(batch.id!)
    const remaining = all.filter(m => m.sourceDocumentId !== documentId)
    if (!remaining.length) continue
    const row = original.get(remaining[0]!.extractionId!)
    if (!row || (batch.strategy !== 'ARTICLE' && batch.strategy !== 'CATALOG')) continue
    const inputs = JSON.parse(String(row.inputs))
    const target = rawBatchTargetPart(inputs.target, true)
    const reasoning = rawBatchTargetPart(inputs.reasoningTarget, true)
    if (!target || (inputs.reasoningTarget && !reasoning)) continue
    const pins: Pins = {
      projectId, schemaRevisionId: String(batch.schemaRevisionId), strategy: batch.strategy,
      sourceRevisionIds: all.map(m => String(m.sourceRevisionId)),
      options: inputs.options, startPage: inputs.startPage ?? null, catalogConcurrency: inputs.catalogConcurrency ?? 1,
    }
    const originalTargets = { targetId: target.id, target,
      ...(reasoning && !isDeepStrictEqual(reasoning, target) ? { reasoningTarget: reasoning } : {}) }
    const valid = computeBatchSelectionDigest({ ...pins, ...originalTargets }) === batch.selectionDigest ||
      (!originalTargets.reasoningTarget && computeBatchSelectionDigest({ ...pins, targetId: target.id }) === batch.selectionDigest) ||
      [...legacyBatchDigests(pins, inputs.target, inputs.reasoningTarget)].some(value => value === batch.selectionDigest)
    if (!valid) continue
    update.run(computeBatchSelectionDigest({ ...pins, ...originalTargets,
      sourceRevisionIds: remaining.map(m => String(m.sourceRevisionId)),
    }), batch.id!)
  }
}
