/**
 * Owns the Batch Extraction read model: a batch is its member durable Extractions, each with its head's status, and the
 * batch's status follows from theirs. Each member keeps its own result/decision cuts, reviewed and exported through
 * the durable repository.
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Database, DatabaseOrm } from 'db'
import { batchExecutionStatus } from './batch.js'
import { DURABLE_EXTRACTION_PROTOCOL, durableStatus } from './durable-contract.js'
import { modelChoice, storedSettings, type ActiveSettings, type ExtractionMethodIntent } from './extraction-method.js'
import { deriveAttempts, readAttemptRows } from './postgres-attempts.js'
import { ownsResearcherBatch } from './postgres-ownership.js'
import type {
  BatchExtractionMemberSnapshot,
  BatchExtractionSnapshot,
  ExtractionModelChoice,
  ExtractionStrategy,
  ProjectOperationStatus,
} from './types.js'

export type DurableBatchExtraction = Readonly<{
  batchExtractionId: string
  projectContextId: string
  schemaRevisionId: string
  extractionSchemaId: string
  extractionSchemaName: string
  schemaRevisionNumber: number
  strategy: ExtractionStrategy
  /** The batch's one admitted method, which every member was admitted with; null for a batch admitted before
   *  methods were recorded. */
  requestedModels: ExtractionModelChoice | null
  requestedSettings: ActiveSettings
  executionStatus: ProjectOperationStatus
  createdAt: Date
  /** Opened before its Schema Revision was approved: a trial round. */
  trial: boolean
  members: readonly BatchExtractionMemberSnapshot[]
}>

export function snapshot(batch: DurableBatchExtraction): BatchExtractionSnapshot {
  return {
    batchExtractionId: batch.batchExtractionId,
    projectContextId: batch.projectContextId,
    schemaRevisionId: batch.schemaRevisionId,
    extractionSchemaId: batch.extractionSchemaId,
    extractionSchemaName: batch.extractionSchemaName,
    schemaRevisionNumber: batch.schemaRevisionNumber,
    strategy: batch.strategy,
    executionStatus: batch.executionStatus,
    createdAt: batch.createdAt,
    trial: batch.trial,
    members: batch.members,
  }
}

/**
 * Batches with their members: the batch's durable Extraction rows are its selection, each with its head's status. A
 * batch is QUEUED while every member is, COMPLETED once every member is completed, failed or stopped, and RUNNING
 * otherwise (a paused member keeps it running until it is resumed or stopped).
 */
export async function loadBatches(
  orm: DatabaseOrm,
  projectContextId: string,
  batchExtractionIds: readonly string[],
): Promise<DurableBatchExtraction[]> {
  if (batchExtractionIds.length === 0) return []
  const batches = await orm.public.BatchExtraction.where((batch) => batch.id.in([...batchExtractionIds]))
    .where({ projectContextId })
    .select('id', 'schemaRevisionId', 'strategy', 'requestedModels', 'requestedSettings', 'createdAt', 'trial')
    .all()
  if (batches.length === 0) return []
  const memberIds = await orm.public.Extraction.where((row) => row.batchExtractionId.in(batches.map((batch) => batch.id)))
    .select('id')
    .all()
  const derived = await deriveAttempts(orm, memberIds.length === 0 ? [] : await readAttemptRows(orm, memberIds.map((row) => row.id)))
  const schemas = await orm.public.SchemaRevision.where(row => row.id.in(batches.map(batch => batch.schemaRevisionId)))
    .select('id', 'extractionSchemaId', 'revisionNumber', 'stabilisedAt').all()
  const owners = schemas.length ? await orm.public.ExtractionSchema.where(row => row.id.in(schemas.map(schema => schema.extractionSchemaId)))
    .select('id', 'name').all() : []
  const schemasById = new Map(schemas.map(schema => [schema.id, schema]))
  const ownersById = new Map(owners.map(owner => [owner.id, owner]))
  const loaded: DurableBatchExtraction[] = []
  for (const id of batchExtractionIds) {
    const batch = batches.find((candidate) => candidate.id === id)
    if (!batch) continue
    const durableMembers = [...derived.values()].filter(({ row }) => row.batchExtractionId === batch.id)
    // A Batch Extraction is visible only while at least one of its members has a live durable head.
    if (durableMembers.length === 0) continue
    const schema = schemasById.get(batch.schemaRevisionId)
    const owner = schema ? ownersById.get(schema.extractionSchemaId) : null
    if (!schema || !owner) throw new Error('Stored Batch Extraction pins are unavailable.')
    const members: BatchExtractionMemberSnapshot[] = durableMembers
      .sort((left, right) => left.row.sourceDocumentId.localeCompare(right.row.sourceDocumentId))
      .map(({ row, head, completed, reviewable, missing, currentReview, resultSchemaRevisionId, resultReviewed }) => ({
        extractionId: row.id,
        sourceDocumentId: row.sourceDocumentId,
        sourceRepresentationRevisionId: row.sourceRepresentationRevisionId,
        executionStatus: durableStatus(head),
        ...(head.generation > 1 ? { inputsRevised: true } : {}),
        ...(resultSchemaRevisionId && { resultSchemaRevisionId, resultReviewed }),
        completed,
        reviewable,
        missingCount: missing,
        // Pilot progress counts a finalized current cut produced by this batch's own Schema Revision only.
        currentReview: resultSchemaRevisionId === batch.schemaRevisionId && currentReview?.schemaRevisionId === batch.schemaRevisionId
          ? currentReview : null,
      }))
    const executionStatus = batchExecutionStatus(members)
    loaded.push({
      batchExtractionId: batch.id,
      projectContextId,
      schemaRevisionId: batch.schemaRevisionId,
      extractionSchemaId: schema.extractionSchemaId,
      extractionSchemaName: owner.name,
      schemaRevisionNumber: schema.revisionNumber,
      strategy: batch.strategy as ExtractionStrategy,
      requestedModels: modelChoice(batch.requestedModels),
      requestedSettings: storedSettings(batch.requestedSettings, batch.strategy as ExtractionStrategy),
      executionStatus,
      createdAt: batch.createdAt,
      // Approved after it was opened, or not at all: the round tried the revision before its approval.
      trial: batch.trial ?? (schema.stabilisedAt === null || batch.createdAt < schema.stabilisedAt),
      members,
    })
  }
  return loaded
}

export async function loadBatch(
  orm: DatabaseOrm,
  projectContextId: string,
  batchExtractionId: string,
): Promise<DurableBatchExtraction | null> {
  return (await loadBatches(orm, projectContextId, [batchExtractionId]))[0] ?? null
}

export async function readBatchForResearcher(
  database: Database,
  researcherAccountId: string,
  projectContextId: string,
  batchExtractionId: string,
): Promise<DurableBatchExtraction | null> {
  const owned = await database.transaction((transaction) =>
    ownsResearcherBatch(transaction, researcherAccountId, projectContextId, batchExtractionId))
  if (!owned) return null
  return loadBatch(database.orm, projectContextId, batchExtractionId)
}

type BatchSelection = {
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  sourceDocumentIds: readonly string[]
  method: ExtractionMethodIntent
}

/** The deterministic ID still serializes two concurrent first admissions. */
export function batchSelectionId(input: BatchSelection): string {
  const selected = [...new Set(input.sourceDocumentIds)].sort((left, right) => left.localeCompare(right))
  const hash = createHash('sha256')
    .update(JSON.stringify([
      DURABLE_EXTRACTION_PROTOCOL,
      input.projectContextId,
      input.schemaRevisionId,
      input.strategy,
      selected,
      input.method,
    ]))
    .digest('hex')
  const variant = (['8', '9', 'a', 'b'] as const)[parseInt(hash[16]!, 16) & 3]
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/** Run again uses a fresh ID. Prefer the newest matching admission, including
 * such runs, so a later normal click also sees the newest PDF readings.
 * Check the complete recorded set and live heads before considering a batch.
 * Do not read historical value payloads or select by document count alone. */
export async function newestEqualBatch(orm: DatabaseOrm, input: BatchSelection): Promise<string | null> {
  const { projectContextId, schemaRevisionId, strategy, method } = input
  const selected = new Set(input.sourceDocumentIds)
  if (!selected.size) return null
  const candidates = (await orm.public.BatchExtraction.where({ projectContextId, schemaRevisionId, strategy })
    .select('id', 'requestedModels', 'requestedSettings')
    .orderBy([row => row.admissionOrder.desc(), row => row.createdAt.desc(), row => row.id.desc()]).all())
    .filter(row => isDeepStrictEqual(modelChoice(row.requestedModels), method.models)
      && isDeepStrictEqual(row.requestedSettings, method.settings))
  for (let start = 0; start < candidates.length; start += 50) {
    const page = candidates.slice(start, start + 50)
    const members = await orm.public.Extraction.where(row => row.batchExtractionId.in(page.map(batch => batch.id)))
      .select('id', 'sourceDocumentId', 'batchExtractionId').all()
    const byBatch = new Map<string, typeof members>()
    for (const member of members) {
      if (!member.batchExtractionId) continue
      const group = byBatch.get(member.batchExtractionId) ?? []
      group.push(member)
      byBatch.set(member.batchExtractionId, group)
    }
    const matches = page.filter(({ id }) => {
      const group = byBatch.get(id)
      return group?.length === selected.size && group.every(m => selected.has(m.sourceDocumentId))
        && new Set(group.map(m => m.sourceDocumentId)).size === selected.size
    })
    if (!matches.length) continue
    const ids = matches.flatMap(batch => byBatch.get(batch.id)!.map(member => member.id))
    const heads = await orm.extraction_runtime.Head.where(row => row.id.in(ids)).where({ deleted: false }).select('id').all()
    const live = new Set(heads.map(head => head.id))
    const match = matches.find(batch => byBatch.get(batch.id)!.every(member => live.has(member.id)))
    if (match) return match.id
  }
  return null
}

/** Whether an identical selection has already been admitted for this Project Context (`!force` replay check). */
export async function batchSelectionExists(
  database: Database,
  projectContextId: string,
  selectionId: string,
  selection?: BatchSelection,
): Promise<boolean> {
  const existing = await database.orm.public.BatchExtraction.select('id').first({
    id: selectionId,
    projectContextId,
  })
  return Boolean(existing || (selection && selection.projectContextId === projectContextId && await newestEqualBatch(database.orm, selection)))
}
