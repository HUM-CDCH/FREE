import type { DatabaseOrm } from './prisma/db.js'
import { savedRevision } from './review-values.js'

type Cut = { extractionId: string; snapshotVersion: number; feedbackVersion: number }
type ExtractionPin = { id: string; schemaRevisionId: string }

/** Resolve the revision that produced a result. Adopting new inputs does not
 * transfer already published snapshots or their finalizations to a new template. */
export async function resultRevisions(
  orm: DatabaseOrm,
  rows: readonly ExtractionPin[],
  heads: ReadonlyMap<string, { selectionId: string; snapshotVersion: number }>,
) {
  const revisions = new Map<string, string>()
  const producers = new Map<string, string>()
  if (heads.size) {
    const selections = await orm.extraction_runtime.Selection.where(s => s.extractionId.in([...heads.keys()]))
      .select('extractionId', 'id', 'schemaRevisionId').all()
    const admitted = new Map(rows.map(row => [row.id, row.schemaRevisionId]))
    const changed = new Set<string>()
    for (const selection of selections) {
      revisions.set(selection.id, selection.schemaRevisionId)
      if (admitted.get(selection.extractionId) !== selection.schemaRevisionId) changed.add(selection.extractionId)
    }
    if (changed.size) {
      const snapshots = await orm.extraction_runtime.Snapshot.where(s => s.extractionId.in([...changed]))
        .select('extractionId', 'version', 'selectionId').all()
      for (const snap of snapshots) {
        const revision = revisions.get(snap.selectionId)
        if (revision) producers.set(`${snap.extractionId}:${snap.version}`, revision)
      }
    }
  }
  return (row: ExtractionPin, version?: number) => {
    const head = heads.get(row.id)
    const snapshotVersion = version ?? head?.snapshotVersion
    if (snapshotVersion) return producers.get(`${row.id}:${snapshotVersion}`) ?? row.schemaRevisionId
    return (head && revisions.get(head.selectionId)) ?? row.schemaRevisionId
  }
}

/**
 * Keep the most recent decision version finalized on each live snapshot.
 * A new correction replaces the projected decision (including its unique ID),
 * even if its value is unchanged. Cell decisions belong only to their snapshot.
 * Changes on other extractions advance the project counter without invalidating this one.
 */
export async function currentReviews<T extends Cut>(
  orm: DatabaseOrm,
  heads: ReadonlyMap<string, { snapshotVersion: number }>,
  reviews: readonly T[],
) {
  const current = new Map<string, T>()
  for (const review of reviews) {
    const id = review.extractionId
    if (heads.get(id)?.snapshotVersion !== review.snapshotVersion) continue
    const known = current.get(id)
    if (!known || known.feedbackVersion < review.feedbackVersion) current.set(id, review)
  }
  if (!current.size) return current

  // Polling a batch needs no value bodies. Only read decisions for changes on
  // a different snapshot, where a cell-only change must be distinguished.
  let oldest = Infinity
  for (const review of current.values()) oldest = Math.min(oldest, review.feedbackVersion)
  const changes = await orm.extraction_runtime.Correction.where(row => row.extractionId.in([...current.keys()]))
    .where(row => row.feedbackVersion.gt(oldest))
    .select('id', 'extractionId', 'feedbackVersion', 'snapshotVersion').all()
  const checkCells: string[] = []
  for (const correction of changes) {
    const review = current.get(correction.extractionId)
    if (!review || correction.feedbackVersion <= review.feedbackVersion) continue
    if (correction.snapshotVersion === review.snapshotVersion) current.delete(correction.extractionId)
    else checkCells.push(correction.id)
  }
  if (checkCells.length) {
    const other = await orm.extraction_runtime.Correction.where(row => row.id.in(checkCells))
      .select('extractionId', 'decision').all()
    for (const { extractionId, decision } of other) {
      if (!decision || typeof decision !== 'object' || !Object.hasOwn(decision, 'approvedCells')) current.delete(extractionId)
    }
  }
  return current
}

type Pilot = ExtractionPin & { currentReview: { snapshotVersion: number } }

/** Check first-approval candidates only. Load one current snapshot per revision
 * at a time and stop reading that revision as soon as a pilot qualifies. */
export async function reviewedPilots(orm: DatabaseOrm, pilots: readonly Pilot[]) {
  const candidates = new Map<string, Pilot[]>()
  for (const pilot of pilots) {
    const group = candidates.get(pilot.schemaRevisionId) ?? []
    group.push(pilot)
    candidates.set(pilot.schemaRevisionId, group)
  }

  const ready = new Set<string>()
  while (candidates.size) {
    const versions = new Map<number, Map<string, string>>()
    for (const [revision, group] of candidates) {
      const pilot = group.pop()!
      if (!group.length) candidates.delete(revision)
      const version = pilot.currentReview.snapshotVersion
      const ids = versions.get(version) ?? new Map<string, string>()
      ids.set(pilot.id, revision)
      versions.set(version, ids)
    }
    for (const [version, ids] of versions) {
      const cuts = await orm.extraction_runtime.Snapshot.where({ version })
        .where(row => row.extractionId.in([...ids.keys()])).select('extractionId', 'values').all()
      for (const cut of cuts) {
        const revision = ids.get(cut.extractionId)!
        if (savedRevision(cut.values) !== revision) continue
        ready.add(revision)
        candidates.delete(revision)
      }
    }
  }
  return ready
}
