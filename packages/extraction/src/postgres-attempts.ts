/**
 * Owns how a durable Extraction reads: its public row's pins, its status from its coordination head (ADR 0017: the
 * head owns the visible lifecycle; DBOS dispatches and recovers attempts), and its latest named finalization. Every read
 * of an Extraction, a document's attempts and a batch's members goes through here. A public Extraction row without a
 * live durable head is not an Extraction this reader shows: it is neither listed, opened nor counted.
 */

import { and, or } from '@prisma-next/sql-orm-client'
import type { DatabaseOrm } from 'db'
import { currentReviews, resultRevisions } from 'db/current-reviews'
import { savedRevision } from 'db/review-values'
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
  /** A publication belongs to its snapshot's selection, even after another adoption. */
  resultSchemaRevisionId?: string
  resultReviewed: boolean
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
  const summaries = new Map<string, { resultSchemaRevisionId?: string; resultReviewed: boolean; reviewable: boolean; missing: number; review: DerivedAttempt['currentReview']; finalizedReview: FinalizedReview | null }>()
  if (heads.size === 0) return summaries
  const finalizations = await orm.extraction_runtime.Finalization.where(row => row.extractionId.in([...heads.keys()]))
    .select('extractionId', 'snapshotVersion', 'feedbackVersion', 'createdAt').orderBy(row => row.createdAt.desc()).all()
  const latest = new Map<string, FinalizedReview>()
  const current = await currentReviews(orm, heads, finalizations)
  for (const { extractionId, ...finalization } of finalizations) {
    if (!latest.has(extractionId)) latest.set(extractionId, finalization)
  }
  // Select all live cuts in one checkout, without reading any historical payload.
  // Pair each version with its own IDs, otherwise an older cut of another member can leak in.
  const groups = new Map<number, string[]>()
  for (const head of heads.values()) {
    summaries.set(head.id, { resultReviewed: current.has(head.id), reviewable: false, missing: 0, review: null, finalizedReview: latest.get(head.id) ?? null })
    if (head.snapshotVersion === 0) continue
    const group = groups.get(head.snapshotVersion) ?? []
    group.push(head.id)
    groups.set(head.snapshotVersion, group)
  }
  if (groups.size) {
    const snapshots = await orm.extraction_runtime.Snapshot.where(row => or(
      ...Array.from(groups, ([version, ids]) => and(row.version.eq(version), row.extractionId.in(ids))),
    )).select('extractionId', 'selectionId', 'values').all()
    // Only adopted members can have a different producer. Read its pin once
    // per publication without loading any historical snapshots or input trees.
    const revised = snapshots.filter(snapshot => heads.get(snapshot.extractionId)!.generation > 1)
    const producers = new Map(revised.length ? (await orm.extraction_runtime.Selection
      .where(selection => selection.id.in(revised.map(snapshot => snapshot.selectionId)))
      .select('id', 'schemaRevisionId').all()).map(selection => [selection.id, selection.schemaRevisionId] as const) : [])
    for (const snapshot of snapshots) {
      const all = summaryValuesSchema.parse(snapshot.values).filter(value => !isRetiredNativePlaceholder(value))
      const values = all.filter(value => value.processing === 'saved')
      const summary = summaries.get(snapshot.extractionId)!
      summary.resultSchemaRevisionId = producers.get(snapshot.selectionId)
      summary.reviewable = values.length > 0
      summary.missing = all.filter(value => value.processing === 'absent').length
      const schemaRevisionId = savedRevision(values), finalized = current.get(snapshot.extractionId)
      if (schemaRevisionId && finalized)
        summary.review = { snapshotVersion: finalized.snapshotVersion, feedbackVersion: finalized.feedbackVersion, createdAt: finalized.createdAt, schemaRevisionId }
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
      resultSchemaRevisionId: head.snapshotVersion ? summaries.get(row.id)?.resultSchemaRevisionId ?? row.schemaRevisionId : undefined,
      resultReviewed: summaries.get(row.id)?.resultReviewed ?? false,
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

/** Every durable Extraction of the document, interactive or a batch member, in any lifecycle state, newest first, with
 *  the heads. The first on the current Source Representation is the one the document opens on, and admission refuses
 *  a single run while it is unfinished (ADR 0020). */
export async function documentAttempts(orm: DatabaseOrm, sourceDocumentId: string): Promise<{
  heads: ReadonlyMap<string, DurableHead>
  candidates: { id: string; schemaRevisionId: string; sourceRepresentationRevisionId: string; createdAt: Date }[]
}> {
  const rows = await orm.public.Extraction.where({ sourceDocumentId })
    .select('id', 'schemaRevisionId', 'sourceRepresentationRevisionId', 'createdAt')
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
  const { heads, candidates: all } = await documentAttempts(orm, input.sourceDocumentId)
  const revisionFor = await resultRevisions(orm, all, heads)
  const family = input.extractionSchemaId && all.length
    ? new Set((await orm.public.SchemaRevision.where({ extractionSchemaId: input.extractionSchemaId }).select('id').all()).map(row => row.id))
    : null
  const candidates = family ? all.filter(row => family.has(revisionFor(row))) : all
  const currentRepresentationId = (await orm.public.SourceRepresentationRevision.where({
    sourceDocumentId: input.sourceDocumentId,
  }).select('id').orderBy([
    (revision) => revision.revisionNumber.desc(),
    (revision) => revision.id.desc(),
  ]).first())?.id
  const newest = all.find(row => row.sourceRepresentationRevisionId === currentRepresentationId)
  const selected = input.extractionId
    ? (candidates.find((candidate) => candidate.id === input.extractionId) ?? null)
    : (candidates.find((candidate) => candidate.sourceRepresentationRevisionId === currentRepresentationId) ?? null)
  if (input.extractionId && !selected) return null
  const representationId = selected?.sourceRepresentationRevisionId ?? currentRepresentationId
  if (!representationId) return null
  // A named review follows the template of its snapshot, including after a change of inputs.
  const finalizations = heads.size ? await orm.extraction_runtime.Finalization.where(row => row.extractionId.in([...heads.keys()]))
    .select('extractionId', 'snapshotVersion', 'feedbackVersion', 'createdAt').orderBy(row => row.createdAt.desc()).all() : []
  const byId = new Map(all.map(row => [row.id, row]))
  let reviewed: typeof finalizations[number] | undefined
  for (const cut of finalizations) {
    if (reviewed && cut.createdAt < reviewed.createdAt) break
    const row = byId.get(cut.extractionId)!
    if (family && !family.has(revisionFor(row, cut.snapshotVersion))) continue
    const previous = reviewed && byId.get(reviewed.extractionId)
    if (!previous || row.createdAt > previous.createdAt || (+row.createdAt === +previous.createdAt && row.id > previous.id))
      reviewed = cut
  }
  const ids = new Set([selected?.id, input.extractionSchemaId ? newest?.id : null, reviewed?.extractionId]
    .filter((id): id is string => !!id))
  const attempts = ids.size ? await deriveAttempts(orm, await readAttemptRows(orm, [...ids])) : new Map<string, DerivedAttempt>()
  const snapshots = new Map<string, Promise<ExtractionAttemptSnapshot>>()
  const resolve = (id?: string, cut?: FinalizedReview, version = cut?.snapshotVersion) => {
    const attempt = id && attempts.get(id)
    if (!attempt) return null
    const schemaRevisionId = revisionFor(attempt.row, version)
    const key = `${attempt.row.id}:${schemaRevisionId}`
    let pending = snapshots.get(key)
    if (!pending) {
      pending = attemptSnapshot(orm, { ...attempt, row: { ...attempt.row, schemaRevisionId } })
      snapshots.set(key, pending)
    }
    return cut ? pending.then(snapshot => ({ ...snapshot, finalizedReview: cut })) : pending
  }
  const [latestAttempt, newestAttempt, latestReviewed] = await Promise.all([
    resolve(selected?.id, undefined, input.extractionId ? input.snapshotVersion : undefined),
    input.extractionSchemaId ? resolve(newest?.id) : null,
    reviewed ? resolve(reviewed.extractionId, {
      snapshotVersion: reviewed.snapshotVersion, feedbackVersion: reviewed.feedbackVersion, createdAt: reviewed.createdAt,
    }) : null,
  ])
  return {
    sourceRepresentationRevisionId: representationId,
    ...(input.extractionSchemaId ? { newestAttempt } : {}),
    latestAttempt, latestReviewed,
  }
}
