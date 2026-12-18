/**
 * Owns how a durable Extraction reads: its public row's pins, its status from its coordination head (ADR 0017: the
 * head owns the visible lifecycle; DBOS dispatches and recovers attempts), and its latest named finalization. Every read
 * of an Extraction, a document's attempts and a batch's members goes through here. A public Extraction row without a
 * live durable head is not an Extraction this reader shows: it is neither listed, opened nor counted.
 */

import type { DatabaseOrm } from 'db'
import { z } from 'zod'
import { durableHeadSchema, durableStatus, durableValueSchema, type DurableHead } from './durable-contract.js'
import { modelChoice, storedSettings } from './extraction-method.js'
import { isRetiredNativePlaceholder } from './value-disagreement.js'
import type {
  DocumentExtractionsSnapshot,
  ExtractionAttemptSnapshot,
  ExtractionStrategy,
  FinalizedReview,
  ReadDocumentExtractionsInput,
} from './types.js'

/** One Extraction row as reads use it. */
export function readAttemptRows(orm: DatabaseOrm, extractionIds: readonly string[]) {
  return orm.public.Extraction.where((row) => row.id.in([...extractionIds]))
    .select(
      'id', 'sourceDocumentId', 'sourceRepresentationRevisionId', 'schemaRevisionId', 'strategy',
      'requestedModels', 'requestedSettings', 'batchExtractionId', 'createdAt',
    )
    .all()
}
export type AttemptRow = Awaited<ReturnType<typeof readAttemptRows>>[number]

/** A row with its durable head, current-cut review summary and latest finalization. */
export type DerivedAttempt = Readonly<{
  row: AttemptRow
  head: DurableHead
  /** The latest named finalization of any of its cuts; the cut it names stays openable beside later work. */
  finalizedReview: FinalizedReview | null
  /** Completion survives Stop and adopting revised inputs. */
  completed: boolean
  /** Whether its current result cut holds saved values to review. */
  reviewable: boolean
  /** How many values its current result cut found nothing for (`absent`): where a review is likely to find most to do. */
  missing: number
  /** A finalization of its current cut whose values share one producing schema (guided pilot progress). */
  currentReview: (FinalizedReview & Readonly<{ schemaRevisionId: string }>) | null
}>

export async function readRuntimeHeads(orm: DatabaseOrm, ids: readonly string[]): Promise<ReadonlyMap<string, DurableHead>> {
  if (!ids.length) return new Map()
  const heads = await orm.extraction_runtime.Head.where(row => row.id.in([...ids])).all()
  return new Map(heads.filter(h => !h.deleted).map(h => [h.id, durableHeadSchema.parse(h)]))
}

// Summaries need only processing, lineage and producing-schema metadata. Opening a result still validates the complete
// durable value and its producer Evidence; a batch poll never repeats that work over every value of every member.
const summaryValuesSchema = z.array(z.object({
  processing: durableValueSchema.shape.processing,
  lineage: z.unknown().optional(),
  schemaRevisionId: durableValueSchema.shape.schemaRevisionId,
}))

/** Guided pilot progress uses a finalized current result cut and its actual
 * producing schema. Historical or mixed-schema reviews never unlock an
 * adopted revision. */
export async function readDurableSummaries(orm: DatabaseOrm, heads: ReadonlyMap<string, DurableHead>) {
  const summaries = new Map<string, { reviewable: boolean; missing: number; review: DerivedAttempt['currentReview']; finalizedReview: FinalizedReview | null }>()
  if (heads.size === 0) return summaries
  const finalizations = await orm.extraction_runtime.Finalization.where(row => row.extractionId.in([...heads.keys()]))
    .select('extractionId', 'snapshotVersion', 'feedbackVersion', 'createdAt').orderBy(row => row.createdAt.desc()).all()
  const latest = new Map<string, FinalizedReview>(), current = new Map<string, FinalizedReview>()
  for (const { extractionId, ...finalization } of finalizations) {
    if (!latest.has(extractionId)) latest.set(extractionId, finalization)
    if (finalization.snapshotVersion === heads.get(extractionId)?.snapshotVersion && !current.has(extractionId))
      current.set(extractionId, finalization)
  }
  // Each version group is one bulk read of exactly the heads' current cuts. Read groups sequentially so a batch
  // poll never queues one pool checkout per member, and never reads historical snapshot payloads.
  const groups = new Map<number, string[]>()
  for (const head of heads.values()) {
    summaries.set(head.id, { reviewable: false, missing: 0, review: null, finalizedReview: latest.get(head.id) ?? null })
    if (head.snapshotVersion === 0) continue
    const group = groups.get(head.snapshotVersion) ?? []
    group.push(head.id)
    groups.set(head.snapshotVersion, group)
  }
  for (const [version, ids] of groups) {
    const snapshots = await orm.extraction_runtime.Snapshot.where(row => row.extractionId.in(ids))
      .where({ version }).select('extractionId', 'values').all()
    for (const snapshot of snapshots) {
      const all = summaryValuesSchema.parse(snapshot.values).filter(value => !isRetiredNativePlaceholder(value))
      const values = all.filter(value => value.processing === 'saved')
      const summary = summaries.get(snapshot.extractionId)!
      summary.reviewable = values.length > 0
      summary.missing = all.filter(value => value.processing === 'absent').length
      const schemaRevisionId = values[0]?.schemaRevisionId, finalized = current.get(snapshot.extractionId)
      if (schemaRevisionId && finalized && values.every(value => value.schemaRevisionId === schemaRevisionId))
        summary.review = { ...finalized, schemaRevisionId }
    }
  }
  return summaries
}

/** The durable Extractions among `rows`, each with its head and review summaries; rows without a live head are omitted. */
export async function deriveAttempts(
  orm: DatabaseOrm,
  rows: readonly AttemptRow[],
): Promise<ReadonlyMap<string, DerivedAttempt>> {
  const heads = await readRuntimeHeads(orm, rows.map(row => row.id))
  const summaries = await readDurableSummaries(orm, heads)
  const completedAttempts = heads.size ? await orm.extraction_runtime.Attempt.where(row => row.extractionId.in([...heads.keys()]))
    .where({ outcome: 'COMPLETED' }).select('extractionId').all() : []
  const completed = new Set(completedAttempts.map(attempt => attempt.extractionId))
  const derived = new Map<string, DerivedAttempt>()
  for (const row of rows) {
    const head = heads.get(row.id)
    if (!head) continue
    derived.set(row.id, {
      row, head,
      finalizedReview: summaries.get(row.id)?.finalizedReview ?? null,
      completed: head.acknowledgement === 'COMPLETED' || completed.has(row.id),
      reviewable: summaries.get(row.id)?.reviewable ?? false,
      missing: summaries.get(row.id)?.missing ?? 0,
      currentReview: summaries.get(row.id)?.review ?? null,
    })
  }
  return derived
}

/** An Extraction as the wire shows it: its pins, its durable status and its latest finalized review cut. Values,
 *  decisions and history are read from the durable repository. */
export async function attemptSnapshot(orm: DatabaseOrm, attempt: DerivedAttempt): Promise<ExtractionAttemptSnapshot> {
  const { row } = attempt
  const representation = await orm.public.SourceRepresentationRevision.select('revisionNumber', 'preprocessId').first({
    id: row.sourceRepresentationRevisionId,
    sourceDocumentId: row.sourceDocumentId,
  })
  const schema = await orm.public.SchemaRevision.select('extractionSchemaId', 'revisionNumber').first({
    id: row.schemaRevisionId,
  })
  if (!representation || !schema) throw new Error('Stored Extraction pins are unavailable.')
  return {
    extractionId: row.id,
    sourceDocumentId: row.sourceDocumentId,
    sourceRepresentationRevisionId: row.sourceRepresentationRevisionId,
    sourceRepresentationRevisionNumber: representation.revisionNumber,
    preprocessId: representation.preprocessId,
    schemaRevisionId: row.schemaRevisionId,
    extractionSchemaId: schema.extractionSchemaId,
    schemaRevisionNumber: schema.revisionNumber,
    strategy: row.strategy as ExtractionStrategy,
    requestedModels: modelChoice(row.requestedModels),
    requestedSettings: storedSettings(row.requestedSettings, row.strategy as ExtractionStrategy),
    batchExtractionId: row.batchExtractionId,
    createdAt: row.createdAt,
    executionStatus: durableStatus(attempt.head),
    finalizedReview: attempt.finalizedReview,
  }
}

async function loadAttempts(
  orm: DatabaseOrm,
  extractionIds: readonly string[],
): Promise<ReadonlyMap<string, ExtractionAttemptSnapshot>> {
  const ids = [...new Set(extractionIds)]
  if (ids.length === 0) return new Map()
  const derived = await deriveAttempts(orm, await readAttemptRows(orm, ids))
  const attempts = new Map<string, ExtractionAttemptSnapshot>()
  for (const [id, attempt] of derived) attempts.set(id, await attemptSnapshot(orm, attempt))
  return attempts
}

/** Every durable Extraction of the document, interactive or a batch member, in any lifecycle state, newest first, with
 *  the heads. The first on the current Source Representation is the one the document opens on, and admission refuses
 *  a single run while it is unfinished (ADR 0020). */
export async function documentAttempts(orm: DatabaseOrm, sourceDocumentId: string): Promise<{
  heads: ReadonlyMap<string, DurableHead>
  candidates: { id: string; sourceRepresentationRevisionId: string; createdAt: Date }[]
}> {
  const rows = await orm.public.Extraction.where({ sourceDocumentId })
    .select('id', 'sourceRepresentationRevisionId', 'createdAt')
    .all()
  const heads = await readRuntimeHeads(orm, rows.map(row => row.id))
  const candidates = rows.filter(row => heads.has(row.id))
    .sort((left, right) =>
      right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id))
  return { heads, candidates }
}

export async function loadDocumentExtractions(
  orm: DatabaseOrm,
  input: ReadDocumentExtractionsInput,
): Promise<DocumentExtractionsSnapshot | null> {
  const { heads, candidates } = await documentAttempts(orm, input.sourceDocumentId)
  const currentRepresentationId = (await orm.public.SourceRepresentationRevision.where({
    sourceDocumentId: input.sourceDocumentId,
  }).select('id').orderBy([
    (revision) => revision.revisionNumber.desc(),
    (revision) => revision.id.desc(),
  ]).first())?.id
  const selected = input.extractionId
    ? (candidates.find((candidate) => candidate.id === input.extractionId) ?? null)
    : (candidates.find((candidate) => candidate.sourceRepresentationRevisionId === currentRepresentationId) ?? null)
  if (input.extractionId && !selected) return null
  const representationId = selected?.sourceRepresentationRevisionId ?? currentRepresentationId
  if (!representationId) return null
  // "Latest reviewed" is the Extraction with the most recent named finalization; its snapshot names that cut.
  const finalizations = heads.size ? await orm.extraction_runtime.Finalization.where(row => row.extractionId.in([...heads.keys()]))
    .select('extractionId', 'createdAt').orderBy(row => row.createdAt.desc()).all() : []
  const reviewedTime = (id: string) => finalizations.find(item => item.extractionId === id)?.createdAt ?? null
  const latestReviewed = candidates
    .filter((row) => reviewedTime(row.id) !== null)
    .sort((left, right) =>
      reviewedTime(right.id)!.getTime() - reviewedTime(left.id)!.getTime() ||
      right.createdAt.getTime() - left.createdAt.getTime() ||
      right.id.localeCompare(left.id))[0] ?? null
  const attempts = await loadAttempts(orm, [
    ...(selected ? [selected.id] : []),
    ...(latestReviewed ? [latestReviewed.id] : []),
  ])
  return {
    sourceRepresentationRevisionId: representationId,
    latestAttempt: selected ? attempts.get(selected.id) ?? null : null,
    latestReviewed: latestReviewed ? attempts.get(latestReviewed.id) ?? null : null,
  }
}
