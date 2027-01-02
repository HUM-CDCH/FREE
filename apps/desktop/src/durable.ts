import { PDF_READER } from 'extraction/extraction-method'
import { createHash, randomUUID } from 'node:crypto'
import {
  durableCellApprovalSchema,
  durableCorrectionSchema,
  durableValueSchema,
  plannedRecords,
  type DurableValue,
  type ValueCheck,
  type ResultPath,
  type SourceRange,
} from 'extraction/durable-contract'
import { isRecord, parseSavedSchemaDefinition, type RecordScope, type SchemaNode } from 'extraction/schema'
import {
  cellDecision,
  committedVersion,
  DOCUMENT_HISTORY_LIMIT,
  feedbackCompatibility,
  fillsMissing,
  historyReading,
  historyRevisions,
  projectReviewPage,
  reviewComplete,
  reviewFits as candidateFits,
  reviewPageWindow,
  type ReviewPageInput,
  valueDecision,
  valueHistoryWindow,
} from 'extraction/durable-review'
import {
  documentHistoryResponseSchema,
  valueHistoryResponseSchema,
  type DocumentHistory,
  type ValueHistory,
} from '../../studio/shared/documentHistory.contract.ts'
import {
  CELLS_SLOT,
  digestableCutDecisions,
  durableStatusOf,
  foldCutCorrections,
  isRetiredNativePlaceholder,
  legacyValueDigest,
  sha256Canonical,
} from './durable-helpers.ts'
import { normalizeLegacyTarget } from './connections.ts'
import { displayName } from './library.ts'
import { canonicalJson, type Job, type Queue, type SelectionRow } from './queue.ts'
import { buildCandidate, type Decision } from './reviews.ts'

export { DOCUMENT_HISTORY_LIMIT }
export const COMPARE_PAGES_LIMIT = 500

export type ResultSchemaRevision = {
  schemaRevisionId: string
  extractionSchemaId: string
  name: string
  revisionNumber: number
  recordScope: RecordScope | null
}

export type PlannedUnitProgress = {
  ordinal: number
  scope: unknown
  entryOrdinal?: number
}

export type LiveProgress = {
  fieldPreview?: import('./field-preview.ts').FieldPreview[]
  previewAttempt?: string | null
  previewSelection?: string
  discovery?: { found: { segment: string; label: string | null; ranges?: SourceRange[] }[] } | null
  reading?: number[]
  recordsFinal?: boolean
  plannedUnits?: PlannedUnitProgress[]
}

export type StoredCandidate = {
  id: string
  fieldId: string
  meaning: string
  node: SchemaNode
  modelDigest: string
  value: unknown
  sourceContext: string | null
  grounded: boolean
}

type StoredCorrectionRow = {
  id: string
  projectId: string
  extractionId: string
  valueId: string
  revision: number
  feedbackVersion: number
  snapshotVersion: number
  selectionId: string
  slot: string
  digest: string
  included: boolean
  createdAt: string
  decision: Decision
  candidate: StoredCandidate | null
}

function invalidReview(): never {
  throw Error('invalid_edit')
}

function asStoredCandidate(raw: unknown): StoredCandidate | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed) || typeof parsed.fieldId !== 'string' || typeof parsed.meaning !== 'string') return null
    return parsed as StoredCandidate
  } catch {
    return null
  }
}

function legacyMatch(row: StoredCorrectionRow | null, value: DurableValue) {
  return !!row && !row.candidate && row.digest === legacyValueDigest(value)
}

function reviewFits(row: StoredCorrectionRow, value: DurableValue) {
  return candidateFits(row, value, legacyMatch(row, value))
}

function formatCorrectionForClient(row: StoredCorrectionRow) {
  // Omit bulky `candidate.sourceContext` (which can hold full document Markdown) from page/history IPC
  // payloads so large batches of decisions never trip the 150 MiB frame cap (#10).
  const candidate = row.candidate
    ? {
        id: row.candidate.id,
        fieldId: row.candidate.fieldId,
        meaning: row.candidate.meaning,
        node: row.candidate.node,
        modelDigest: row.candidate.modelDigest,
        value: row.candidate.value,
        grounded: row.candidate.grounded,
      }
    : undefined
  // Defense-in-depth (#12): any non-whole-value row always carries `approvedCells` so Studio Undo
  // never misclassifies legacy migrated cell rows as whole-value decisions.
  const decision = {
    ...row.decision,
    ...(row.slot !== '[]' && row.decision.approvedCells === undefined ? { approvedCells: [] as ResultPath[] } : {}),
  }
  return {
    id: row.id,
    projectId: row.projectId,
    extractionId: row.extractionId,
    valueId: row.valueId,
    revision: row.revision,
    feedbackVersion: row.feedbackVersion,
    snapshotVersion: row.snapshotVersion,
    selectionId: row.selectionId,
    included: row.included,
    createdAt: row.createdAt,
    decision,
    ...(candidate ? { candidate } : {}),
  }
}

function clientReview(row: StoredCorrectionRow | null, value: DurableValue) {
  return { correction: row && formatCorrectionForClient(row), legacyMatch: legacyMatch(row, value) }
}

function normalizeDisplayTarget(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null
  const normalized = normalizeLegacyTarget(raw)
  if (normalized) return normalized
  if (raw.provider === 'codex') {
    return {
      ...raw,
      provider: 'codex-cli',
      baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl ? raw.baseUrl : 'codex://local',
    }
  }
  return raw
}

function targetModelKey(target: Record<string, unknown> | null, fallback?: string): string | null {
  if (target && typeof target.id === 'string' && target.id) {
    return typeof target.model === 'string' && target.model ? `${target.id}::${target.model}` : target.id
  }
  return fallback || null
}

function formatSelection(row: SelectionRow) {
  const inputs = row.inputs
  const schemaTree = inputs.schema
  const options = isRecord(inputs.options) ? inputs.options : {}
  const target = normalizeDisplayTarget(inputs.target)
  const reasoningTarget = normalizeDisplayTarget(inputs.reasoningTarget)
  const startPage =
    typeof inputs.startPage === 'number'
      ? inputs.startPage
      : typeof options.start_page === 'number'
        ? options.start_page
        : null
  const methodSettings = options.reader === PDF_READER ? { reader: options.reader } :
    'unified' in options && isRecord(options.unified)
      ? { unified: options.unified }
      : 'article' in options && isRecord(options.article)
        ? { article: options.article }
        : options
  const fieldsKey = targetModelKey(target, inputs.model)
  const reasoningKey = targetModelKey(reasoningTarget) ?? fieldsKey
  const method = {
    models: fieldsKey ? { fields: fieldsKey, reasoning: reasoningKey ?? fieldsKey } : null,
    settings: methodSettings,
  }
  const resolved = {
    protocol: 1,
    plannerVersion: 1,
    promptVersion: 1,
    ...(inputs.replayKeyVersion === 4 ? { replayKeyVersion: 4 } : { fieldPreviewVersion: 1 }),
    options,
    startPage,
    ...(typeof inputs.catalogConcurrency === 'number' ? { catalogConcurrency: inputs.catalogConcurrency } : {}),
  }
  return {
    id: row.id,
    extractionId: row.job,
    ordinal: row.ordinal,
    schemaRevisionId: inputs.schemaRevisionId,
    schemaHash: sha256Canonical(schemaTree ?? null),
    schemaTree,
    method,
    resolved,
    digest: sha256Canonical([schemaTree, method, resolved, inputs.generation, inputs.sourceDigest]),
    createdAt: row.createdAt,
    historicalSnapshot: row.historicalSnapshot,
    reprocessValueIds: row.reprocessValueIds,
    target,
    reasoningTarget,
  }
}

export class DurableStore {
  private readonly q: Queue

  constructor(q: Queue) {
    this.q = q
  }

  private projectFeedbackVersion(projectId: string): number {
    return Number(
      this.q.db
        .prepare(
          `SELECT max(
            coalesce((SELECT max(revision) FROM correction WHERE project=?), 0),
            coalesce((SELECT max(f.revision) FROM finalization f JOIN job j ON j.id=f.job WHERE j.project=?), 0),
            coalesce((SELECT max(rl.revision) FROM review_limit rl JOIN job j ON j.id=rl.job WHERE j.project=?), 0)
          ) AS n`,
        )
        .get(projectId, projectId, projectId)!.n,
    )
  }

  private maxValueRevision(jobId: string, valueId: string): number {
    return Number(
      this.q.db
        .prepare('SELECT coalesce(max(valueRevision),0) AS n FROM correction WHERE job=? AND valueId=?')
        .get(jobId, valueId)!.n,
    )
  }

  private loadCorrectionsUpTo(jobId: string, feedbackVersion: number, valueId?: string): StoredCorrectionRow[] {
    const sql = valueId
      ? `SELECT id,project,revision,job,version,valueId,valueRevision,slot,digest,decision,included,candidate,createdAt
         FROM correction WHERE job=? AND revision<=? AND valueId=? ORDER BY revision ASC`
      : `SELECT id,project,revision,job,version,valueId,valueRevision,slot,digest,decision,included,candidate,createdAt
         FROM correction WHERE job=? AND revision<=? ORDER BY revision ASC`
    const rows = valueId
      ? this.q.db.prepare(sql).all(jobId, feedbackVersion, valueId)
      : this.q.db.prepare(sql).all(jobId, feedbackVersion)
    const selectionCache = new Map<number, string>()
    const valueSelectionCache = new Map<number, Map<string, string>>()
    const selectionForVersion = (ver: number) => {
      let sel = selectionCache.get(ver)
      if (!sel) {
        try {
          sel = this.q.selectionAt(jobId, ver)
        } catch {
          sel = this.q.get(jobId).inputs.selectionId
        }
        selectionCache.set(ver, sel)
      }
      return sel
    }
    // Attribute each correction to the corrected value's own producing selectionId (#12).
    const producingSelectionFor = (ver: number, valId: string) => {
      let map = valueSelectionCache.get(ver)
      if (!map) {
        map = new Map<string, string>()
        if (ver > 0) {
          try {
            for (const v of this.snapshotValues(jobId, ver).values) {
              map.set(v.id, v.selectionId)
            }
          } catch {
            /* fall back to checkpoint selection below */
          }
        }
        valueSelectionCache.set(ver, map)
      }
      return map.get(valId) ?? selectionForVersion(ver)
    }
    return rows.map(row => {
      const ver = Number(row.version)
      const valId = String(row.valueId)
      return {
        id: String(row.id),
        projectId: String(row.project),
        extractionId: String(row.job),
        valueId: valId,
        revision: Number(row.valueRevision),
        feedbackVersion: Number(row.revision),
        snapshotVersion: ver,
        selectionId: producingSelectionFor(ver, valId),
        slot: String(row.slot),
        digest: String(row.digest),
        included: row.included === 1,
        createdAt: String(row.createdAt),
        decision: JSON.parse(String(row.decision)) as Decision,
        candidate: asStoredCandidate(row.candidate),
      }
    })
  }

  private resultSchemaRevisions(jobId: string, projectId: string): ResultSchemaRevision[] {
    const selections = this.q.selections(jobId)
    const revIds = [...new Set(selections.map(s => s.inputs.schemaRevisionId).filter(Boolean))]
    if (!revIds.length) return []
    const placeholders = revIds.map(() => '?').join(',')
    const rows = this.q.db
      .prepare(
        `SELECT r.id AS schemaRevisionId, r.extractionSchemaId, s.name, r.revisionNumber, r.definition
         FROM schema_revision r
         JOIN extraction_schema s ON s.id = r.extractionSchemaId
         WHERE r.id IN (${placeholders}) AND s.projectId = ?
         ORDER BY r.revisionNumber ASC, r.id ASC`,
      )
      .all(...revIds, projectId)
    return rows.map(row => {
      let recordScope: RecordScope | null = null
      try {
        const def = JSON.parse(String(row.definition)) as { recordScope?: unknown }
        if (def.recordScope === 'document' || def.recordScope === 'records') recordScope = def.recordScope
      } catch {
        /* leave null */
      }
      return {
        schemaRevisionId: String(row.schemaRevisionId),
        extractionSchemaId: String(row.extractionSchemaId),
        name: String(row.name),
        revisionNumber: Number(row.revisionNumber),
        recordScope,
      }
    })
  }

  // A checkpoint carries zero or one immutable review cut, separate from the
  // values used by adoption, correction history and approval digests.
  private assessmentVersion(jobId: string, version: number): number {
    return version && this.q.db.prepare(
      "SELECT 1 FROM checkpoint WHERE job=? AND version=? AND json_type(header, '$.snapshot.reviewChecks')='object'",
    ).get(jobId, version) ? 1 : 0
  }

  private snapshotValues(jobId: string, version: number): { values: DurableValue[]; reviewChecks?: Record<string, ValueCheck>; coverage: Record<string, unknown> | null; recordScopes?: Record<string, unknown> } {
    if (version === 0) return { values: [], coverage: null }
    const packet = this.q.latest(jobId, version)
    if (!packet) throw Error('unknown_extraction')
    const values = durableValueSchema
      .array()
      .parse(packet.snapshot.values)
      .filter(v => !isRetiredNativePlaceholder(v))
    const recordScopes = isRecord(packet.snapshot.recordScopes) ? packet.snapshot.recordScopes : undefined
    const reviewChecks = isRecord(packet.snapshot.reviewChecks)
      ? packet.snapshot.reviewChecks as Record<string, ValueCheck>
      : undefined
    return { values, coverage: packet.snapshot.coverage ?? null, recordScopes, reviewChecks }
  }

  snapshotValue(id: string, snapshotVersion: number, valueId: string): { head: Job; value: DurableValue } | null {
    let head: Job
    try {
      head = this.q.get(id)
    } catch {
      return null
    }
    if (!committedVersion(snapshotVersion, head.version, 1)) return null
    const { values } = this.snapshotValues(id, snapshotVersion)
    const value = values.find(v => v.id === valueId)
    return value ? { head, value } : null
  }

  activeGuidance(projectId: string): Array<{ id: string; candidate: StoredCandidate }> {
    const rows = this.q.db
      .prepare(
        `SELECT id, job, valueId, valueRevision, slot, decision, included, candidate
         FROM correction WHERE project=? ORDER BY revision DESC`,
      )
      .all(projectId)
    const newest = new Map<string, number>()
    const out: Array<{ id: string; candidate: StoredCandidate }> = []
    for (const row of rows) {
      const key = `${String(row.job)}:${String(row.valueId)}`
      const valRev = Number(row.valueRevision)
      if (!newest.has(key)) newest.set(key, valRev)
      if (valRev !== newest.get(key)) continue
      if (String(row.slot) !== '[]' || row.included !== 1) continue
      const decision = JSON.parse(String(row.decision)) as Decision
      if (decision.approvedCells !== undefined || decision.action !== 'EDITED') continue
      const candidate = asStoredCandidate(row.candidate)
      if (candidate && typeof candidate.sourceContext === 'string' && candidate.sourceContext.length > 0) {
        out.push({ id: String(row.id), candidate })
      }
    }
    return out
  }

  read(id: string, live?: LiveProgress) {
    let head: Job
    try {
      head = this.q.get(id)
    } catch {
      throw Error('unknown_extraction')
    }
    const selectionRow = this.q.selection(id, head.inputs.selectionId)
    if (!selectionRow) throw Error('unknown_extraction')
    const pendingRow = head.pendingSelection ? this.q.selection(id, head.pendingSelection) ?? null : null
    const countsRow = this.q.db
      .prepare(
        `SELECT count(*) FILTER (WHERE answered=0) AS pending,
                count(*) FILTER (WHERE answered=1) AS saved
         FROM call WHERE job=?`,
      )
      .get(id)
    const pendingCalls = Number(countsRow?.pending ?? 0)
    const savedCalls = Number(countsRow?.saved ?? 0)
    const counts = {
      inFlight: head.state === 'running' ? pendingCalls : 0,
      saved: savedCalls,
      pending: pendingCalls,
    }
    const status = durableStatusOf(head)
    let records: ReturnType<typeof plannedRecords> | null = null
    let recordsFinal = status === 'COMPLETED'
    if (head.inputs.strategy === 'CATALOG') {
      const recordIdOf = (scope: unknown) => sha256Canonical(['record', head.inputs.sourceRevisionId, scope])
      if (head.state === 'running' && Array.isArray(live?.plannedUnits)) {
        const liveUnits = live.plannedUnits
          .filter(u => Number.isInteger(u.ordinal) && u.ordinal >= 0)
          .map(u => ({
            ordinal: u.ordinal,
            scope: u.scope,
            recordId: recordIdOf(u.scope),
            ...(typeof u.entryOrdinal === 'number' ? { entryOrdinal: u.entryOrdinal } : {}),
          }))
          .sort((a, b) => a.ordinal - b.ordinal)
        if (liveUnits.length > 0 || live.recordsFinal === true) {
          records = plannedRecords(liveUnits)
        }
        if (typeof live.recordsFinal === 'boolean') {
          recordsFinal = status === 'COMPLETED' || live.recordsFinal
        }
      }
      if (records === null && head.version > 0) {
        const snap = this.snapshotValues(id, head.version)
        const units: Array<{ ordinal: number; scope: unknown; recordId?: string }> = []
        if (snap.recordScopes) {
          for (const [ordStr, scope] of Object.entries(snap.recordScopes)) {
            const ordinal = Number(ordStr)
            if (Number.isInteger(ordinal) && ordinal >= 0) {
              units.push({ ordinal, scope, recordId: recordIdOf(scope) })
            }
          }
        } else {
          const completedScopes = isRecord(snap.coverage?.completedScopes)
            ? Object.values(snap.coverage!.completedScopes)
            : []
          let ord = 0
          for (const entry of completedScopes) {
            if (isRecord(entry) && entry.scope !== undefined) {
              units.push({ ordinal: ord++, scope: entry.scope, recordId: recordIdOf(entry.scope) })
            }
          }
        }
        units.sort((a, b) => a.ordinal - b.ordinal)
        if (units.length > 0 || status === 'COMPLETED') {
          records = plannedRecords(units)
        }
        recordsFinal = status === 'COMPLETED' || live?.recordsFinal === true || snap.coverage?.processingComplete === true
      }
    }
    const feedbackVersion = this.projectFeedbackVersion(head.inputs.projectId)
    const latestFinRow = this.q.db
      .prepare(
        `SELECT id, revision FROM finalization
         WHERE job=? AND version=? AND revision<=?
         ORDER BY revision DESC LIMIT 1`,
      )
      .get(id, head.version, feedbackVersion)
    const latestFinalization = latestFinRow
      ? { id: String(latestFinRow.id), feedbackVersion: Number(latestFinRow.revision) }
      : null
    const readCleanFloor = (sel: SelectionRow | null): number => {
      if (!sel) return 0
      const floor = sel.inputs.cleanRestartAfterVersion
      return typeof floor === 'number' && Number.isSafeInteger(floor) && floor > 0 ? floor : 0
    }
    const cleanFloor = Math.max(
      readCleanFloor(selectionRow),
      readCleanFloor(pendingRow),
      this.q.restoredCleanFloor(id),
    )
    const requiresCleanRestart = head.version > 0 && cleanFloor >= head.version
    const srcDocRow = this.q.db
      .prepare('SELECT documentId FROM source_revision WHERE id=?')
      .get(head.inputs.sourceRevisionId) as { documentId?: string } | undefined
    const sourceDocumentId =
      typeof srcDocRow?.documentId === 'string' && srcDocRow.documentId ? srcDocRow.documentId : undefined
    return {
      protocol: 1 as const,
      projectId: head.inputs.projectId,
      ...(sourceDocumentId ? { sourceDocumentId } : {}),
      extractionId: id,
      strategy: head.inputs.strategy as 'ARTICLE' | 'CATALOG',
      status,
      controlVersion: head.controlVersion,
      pendingResume: head.pendingResume,
      requiresCleanRestart,
      selection: formatSelection(selectionRow),
      pendingSelection: pendingRow ? formatSelection(pendingRow) : null,
      schemaRevisions: this.resultSchemaRevisions(id, head.inputs.projectId),
      source: {
        sourceRevisionId: head.inputs.sourceRevisionId,
        generation: head.inputs.generation,
        digest: head.inputs.sourceDigest,
        sha256: head.inputs.sourceSha256,
        name: displayName(String(head.inputs.sourceName ?? '')),
      },
      sourceRevisionId: head.inputs.sourceRevisionId,
      snapshotVersion: head.version,
      assessmentVersion: this.assessmentVersion(id, head.version),
      assessmentAwaited: false,
      feedbackVersion,
      latestFinalization,
      counts,
      failure: head.error ? { code: head.error } : null,
      records,
      recordsFinal,
      reading: live?.reading ?? [],
      ...(head.state === 'running' && head.intent === 'RUN' && head.attempt &&
        live?.previewAttempt === head.attempt && live.previewSelection === head.inputs.selectionId &&
        live.fieldPreview?.length ? { fieldPreview: live.fieldPreview } : {}),
      attempt: head.attempt ? { id: head.attempt, workflowId: `desktop:${id}:${head.attempt}` } : null,
      ...(live?.discovery !== undefined ? { discovery: live.discovery } : {}),
    }
  }

  page(
    id: string,
    input: ReviewPageInput = {},
    options?: { unbounded?: boolean },
  ) {
    let head: Job
    try {
      head = this.q.get(id)
    } catch {
      throw Error('unknown_extraction')
    }
    const snapshotVersion = input.snapshotVersion ?? head.version
    const latestFeedback = this.projectFeedbackVersion(head.inputs.projectId)
    const feedbackVersion = input.feedbackVersion ?? latestFeedback
    if (
      !committedVersion(snapshotVersion, head.version) ||
      !committedVersion(feedbackVersion, latestFeedback) ||
      (input.assessmentVersion !== undefined && !committedVersion(input.assessmentVersion, 1))
    ) {
      throw Error('invalid_request')
    }
    const window = reviewPageWindow(input, options)
    if (!window) throw Error('invalid_request')
    const { offset, limit } = window

    const { values: allValues, coverage, reviewChecks } = this.snapshotValues(id, snapshotVersion)
    const assessmentVersion = input.assessmentVersion ?? (reviewChecks ? 1 : 0)
    if (assessmentVersion && !reviewChecks) throw Error('invalid_request')
    const valuesById = new Map(allValues.map(v => [v.id, v]))
    const rawCorrections = this.loadCorrectionsUpTo(id, feedbackVersion)
    const cuts = foldCutCorrections(rawCorrections, snapshotVersion, valuesById)

    const exactFin = this.q.db
      .prepare('SELECT id,version,revision,createdAt FROM finalization WHERE job=? AND version=? AND revision=?')
      .get(id, snapshotVersion, feedbackVersion)
    const finalization = exactFin
      ? {
          id: String(exactFin.id),
          snapshotVersion: Number(exactFin.version),
          feedbackVersion: Number(exactFin.revision),
          createdAt: String(exactFin.createdAt),
        }
      : null
    const namedFin = exactFin
      ? null
      : this.q.db
          .prepare(
            `SELECT id,version,revision,createdAt,decisionDigest FROM finalization
             WHERE job=? AND version=? AND revision<=?
             ORDER BY revision DESC LIMIT 1`,
          )
          .get(id, snapshotVersion, feedbackVersion)
    const review = finalization
      ? { ...finalization, changed: false }
      : namedFin
        ? {
            id: String(namedFin.id),
            snapshotVersion: Number(namedFin.version),
            feedbackVersion: Number(namedFin.revision),
            createdAt: String(namedFin.createdAt),
            changed: sha256Canonical(digestableCutDecisions(cuts)) !== String(namedFin.decisionDigest),
          }
        : null

    const { projected, reviewCounts } = projectReviewPage(allValues, value => {
      const cut = cuts.get(value.id)
      return {
        ...clientReview(cut?.projected ?? null, value),
        reviewRevision: cut?.reviewRevision,
        approvedCells: cut?.approvedCells,
        editedCells: cut?.editedCells,
        check: assessmentVersion && reviewChecks && Object.hasOwn(reviewChecks, value.id)
          ? reviewChecks[value.id] : undefined,
      }
    })

    const selected = input.valueId ? projected.filter(v => v.id === input.valueId) : projected
    let schemaRevisionId = head.inputs.schemaRevisionId
    let selectionId = head.inputs.selectionId
    if (snapshotVersion > 0) {
      const selId = this.q.selectionAt(id, snapshotVersion)
      selectionId = selId
      const sel = this.q.selection(id, selId)
      if (sel) schemaRevisionId = sel.inputs.schemaRevisionId
    }

    return {
      extractionId: id,
      snapshotVersion,
      assessmentVersion,
      feedbackVersion,
      finalization,
      review,
      reviewCounts,
      status: durableStatusOf(head),
      coverage,
      selectionId,
      schemaRevisionId,
      schemaRevisions: this.resultSchemaRevisions(id, head.inputs.projectId),
      total: selected.length,
      values: selected.slice(offset, offset + limit),
      next:
        offset + limit < selected.length
          ? { snapshotVersion, assessmentVersion, feedbackVersion, offset: offset + limit, limit }
          : null,
    }
  }

  saveCorrection(
    id: string,
    valueId: string,
    raw: unknown,
    sourceContext?: Record<string, unknown>,
    options?: { omitCandidate?: boolean; omitSourceContext?: boolean },
  ) {
    const parsed = durableCorrectionSchema.safeParse(raw)
    if (!parsed.success) throw Error('invalid_edit')
    const input = parsed.data
    return this.q.write(() => {
      let head: Job
      try {
        head = this.q.get(id)
      } catch {
        throw Error('unknown_extraction')
      }
      if (input.snapshotVersion > head.version) throw Error('invalid_edit')
      const { values } = this.snapshotValues(id, input.snapshotVersion)
      const value = values.find(v => v.id === valueId)
      if (!value) throw Error('invalid_edit')
      if (value.processing === 'absent' && !fillsMissing(input.action)) throw Error('invalid_edit')
      if (value.processing !== 'saved' && value.processing !== 'absent') throw Error('invalid_edit')
      const currentValueRev = this.maxValueRevision(id, valueId)
      if (currentValueRev !== input.expectedRevision) throw Error('revision_conflict')
      const decision: Decision = valueDecision(value, input, invalidReview)

      const corrId = randomUUID()
      const nextValueRev = currentValueRev + 1
      const nextFeedback = this.projectFeedbackVersion(head.inputs.projectId) + 1
      const omitCandidate = options?.omitCandidate === true
      const omitSourceContext = options?.omitSourceContext === true
      const included = !omitCandidate && !omitSourceContext && input.included && input.action === 'EDITED'
      const candidate = omitCandidate
        ? null
        : buildCandidate(corrId, value, decision, head.inputs.sourceRevisionId, sourceContext, { omitSourceContext })
      const now = new Date().toISOString()
      this.q.db
        .prepare(
          `INSERT INTO correction(
            project,revision,id,job,version,valueId,valueRevision,slot,digest,decision,included,candidate,createdAt
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          head.inputs.projectId,
          nextFeedback,
          corrId,
          id,
          input.snapshotVersion,
          valueId,
          nextValueRev,
          '[]',
          legacyValueDigest(value),
          JSON.stringify(decision),
          included ? 1 : 0,
          candidate ? JSON.stringify(candidate) : null,
          now,
        )
      return { id: corrId, revision: nextValueRev, feedbackVersion: nextFeedback, included }
    })
  }

  saveCellApproval(
    id: string,
    valueId: string,
    raw: unknown,
    options?: { omitCandidate?: boolean; omitSourceContext?: boolean },
  ) {
    const parsed = durableCellApprovalSchema.safeParse(raw)
    if (!parsed.success) throw Error('invalid_edit')
    const input = parsed.data
    return this.q.write(() => {
      let head: Job
      try {
        head = this.q.get(id)
      } catch {
        throw Error('unknown_extraction')
      }
      if (input.snapshotVersion > head.version) throw Error('invalid_edit')
      const { values } = this.snapshotValues(id, input.snapshotVersion)
      const value = values.find(v => v.id === valueId)
      if (!value || value.processing !== 'saved') throw Error('invalid_edit')
      const currentValueRev = this.maxValueRevision(id, valueId)
      if (currentValueRev !== input.expectedRevision) throw Error('revision_conflict')

      const baseFeedback = this.projectFeedbackVersion(head.inputs.projectId)
      const existingRows = this.loadCorrectionsUpTo(id, baseFeedback, valueId)
      const lastWhole = [...existingRows].reverse().find(r => r.slot === '[]')
      const wholeDecision = lastWhole && reviewFits(lastWhole, value) ? lastWhole.decision : undefined
      const priorCut = foldCutCorrections(existingRows, input.snapshotVersion, new Map([[value.id, value]])).get(valueId)
      const { decision, cells, action, tableCounts } = cellDecision(value, input, wholeDecision, priorCut, invalidReview)

      const corrId = randomUUID()
      const nextValueRev = currentValueRev + 1
      const nextFeedback = baseFeedback + 1
      const omitCandidate = options?.omitCandidate === true
      const omitSourceContext = options?.omitSourceContext === true
      const candidate = omitCandidate
        ? null
        : buildCandidate(corrId, value, decision, head.inputs.sourceRevisionId, undefined, { omitSourceContext })
      const now = new Date().toISOString()
      this.q.db
        .prepare(
          `INSERT INTO correction(
            project,revision,id,job,version,valueId,valueRevision,slot,digest,decision,included,candidate,createdAt
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          head.inputs.projectId,
          nextFeedback,
          corrId,
          id,
          input.snapshotVersion,
          valueId,
          nextValueRev,
          CELLS_SLOT,
          legacyValueDigest(value),
          JSON.stringify(decision),
          0,
          candidate ? JSON.stringify(candidate) : null,
          now,
        )

      const reviewRow = this.q.db
        .prepare(
          `SELECT id,version,revision,createdAt FROM finalization
           WHERE job=? AND version=? AND revision<?
           ORDER BY revision DESC LIMIT 1`,
        )
        .get(id, input.snapshotVersion, nextFeedback)
      return {
        id: corrId,
        revision: nextValueRev,
        feedbackVersion: nextFeedback,
        included: false,
        extractionId: id,
        valueId,
        snapshotVersion: input.snapshotVersion,
        baseRevision: input.expectedRevision,
        baseFeedbackVersion: baseFeedback,
        cells,
        action,
        tableCounts,
        review: reviewRow
          ? {
              id: String(reviewRow.id),
              snapshotVersion: Number(reviewRow.version),
              feedbackVersion: Number(reviewRow.revision),
              createdAt: String(reviewRow.createdAt),
              changed: true as const,
            }
          : null,
      }
    })
  }

  /**
   * A review may be finalized against any committed snapshot
   * (including paused, failed, or running jobs) once every `processing === 'saved'` value
   * in that snapshot has a compatible non-PENDING decision at `(snapshotVersion, feedbackVersion)`.
   */
  finalize(id: string, input: { snapshotVersion: number; feedbackVersion: number }) {
    return this.q.write(() => {
      let head: Job
      try {
        head = this.q.get(id)
      } catch {
        throw Error('unknown_extraction')
      }
      const latestFeedback = this.projectFeedbackVersion(head.inputs.projectId)
      if (
        !committedVersion(input.snapshotVersion, head.version, 1) ||
        !committedVersion(input.feedbackVersion, latestFeedback)
      ) {
        throw Error('invalid_request')
      }
      const { values } = this.snapshotValues(id, input.snapshotVersion)
      const valuesById = new Map(values.map(v => [v.id, v]))
      const rows = this.loadCorrectionsUpTo(id, input.feedbackVersion)
      const cuts = foldCutCorrections(rows, input.snapshotVersion, valuesById)
      const complete = reviewComplete(values, value => {
        const correction = cuts.get(value.id)?.projected ?? null
        return { correction, legacyMatch: legacyMatch(correction, value) }
      })
      if (!complete) throw Error('unreviewed_values')
      const decisionDigest = sha256Canonical(digestableCutDecisions(cuts))
      const existing = this.q.db
        .prepare('SELECT id,decisionDigest,createdAt FROM finalization WHERE job=? AND version=? AND revision=?')
        .get(id, input.snapshotVersion, input.feedbackVersion)
      if (existing) {
        return {
          id: String(existing.id),
          snapshotVersion: input.snapshotVersion,
          feedbackVersion: input.feedbackVersion,
          decisionDigest: String(existing.decisionDigest),
          createdAt: String(existing.createdAt),
        }
      }
      const finId = randomUUID()
      const now = new Date().toISOString()
      this.q.db
        .prepare('INSERT INTO finalization(job,version,revision,id,decisionDigest,createdAt) VALUES(?,?,?,?,?,?)')
        .run(id, input.snapshotVersion, input.feedbackVersion, finId, decisionDigest, now)
      return {
        id: finId,
        snapshotVersion: input.snapshotVersion,
        feedbackVersion: input.feedbackVersion,
        decisionDigest,
        createdAt: now,
      }
    })
  }

  historySummary(id: string) {
    let head: Job
    try {
      head = this.q.get(id)
    } catch {
      throw Error('unknown_extraction')
    }
    const selections = this.q.selections(id).map(formatSelection)
    const checkpoints = this.q.checkpoints(id)
    const snapshots = checkpoints.map(cp => {
      const valueCount = Number(
        this.q.db
          .prepare(
            `SELECT count(*) AS n FROM part
             WHERE job=? AND first<=? AND (until IS NULL OR until>?)
               AND path LIKE '["snapshot","values",%'`,
          )
          .get(id, cp.version, cp.version)!.n,
      )
      return {
        id: `${id}:v${cp.version}`,
        version: cp.version,
        valueCount,
        createdAt: cp.createdAt,
      }
    })
    const finalizations = this.q.db
      .prepare('SELECT id,version,revision,decisionDigest,createdAt FROM finalization WHERE job=? ORDER BY rowid ASC')
      .all(id)
      .map(row => ({
        id: String(row.id),
        extractionId: id,
        snapshotVersion: Number(row.version),
        feedbackVersion: Number(row.revision),
        decisionDigest: String(row.decisionDigest),
        createdAt: String(row.createdAt),
      }))
    const projectModelMeta = (t: Record<string, unknown>) => ({
      ...(typeof t.id === 'string' ? { id: t.id } : {}),
      provider: t.provider,
      model: t.model,
      baseUrl: t.baseUrl,
      ...(typeof t.credential === 'string' ? { credential: t.credential } : {}),
      ...(typeof t.contextTokens === 'number' ? { contextTokens: t.contextTokens } : {}),
      ...(typeof t.maxTokens === 'number' ? { maxTokens: t.maxTokens } : {}),
    })
    const effective = selections.map(sel => {
      const effectiveReasoning = sel.reasoningTarget ?? sel.target
      return {
        id: sel.id,
        configuration: {
          models: sel.target
            ? {
                fields: projectModelMeta(sel.target),
                reasoning: projectModelMeta(effectiveReasoning ?? sel.target),
              }
            : {},
          options: sel.resolved.options,
        },
      }
    })
    return {
      schemaRevisions: this.resultSchemaRevisions(id, head.inputs.projectId),
      selections,
      snapshots,
      finalizations,
      effective,
    }
  }

  history(id: string, options?: { valueId?: string; includeSnapshots?: boolean }) {
    const summary = this.historySummary(id)
    const head = this.q.get(id)
    const includeSnapshots = options?.includeSnapshots !== false
    const checkpoints = this.q.checkpoints(id)
    const snapshots = includeSnapshots
      ? checkpoints.map(cp => {
          const packet = this.q.latest(id, cp.version)
          return {
            id: `${id}:v${cp.version}`,
            extractionId: id,
            version: cp.version,
            selectionId: cp.selection,
            values: packet?.snapshot.values ?? [],
            coverage: packet?.snapshot.coverage ?? null,
            createdAt: cp.createdAt,
          }
        })
      : []
    const corrections = this.loadCorrectionsUpTo(
      id,
      this.projectFeedbackVersion(head.inputs.projectId),
      options?.valueId,
    ).map(row => formatCorrectionForClient(row))
    const attemptsSeen = new Map<string, { id: string; selectionId: string; fence: number; createdAt: string }>()
    let fence = 1
    for (const cp of checkpoints) {
      if (!attemptsSeen.has(cp.attempt)) {
        attemptsSeen.set(cp.attempt, {
          id: cp.attempt,
          selectionId: cp.selection,
          fence: fence++,
          createdAt: cp.createdAt,
        })
      }
    }
    const captures: Array<Record<string, unknown>> = []
    if (includeSnapshots) {
      // Reconstruct per-(selection, attempt, unitKey) call audit records chronologically across every
      // checkpoint (#11, #20): preserves the original attemptId across Pause/Resume, retains separate
      // records when explicit reprocessing re-runs the same unit key under a new selection, and uses
      // the guidance-aware `promptDigest` for `inputDigest` when present.
      let prevSelection: string | null = null
      let prevAnswers: Record<string, string> = Object.create(null)
      const capturedAttempts = new Set<string>()
      for (const cp of checkpoints) {
        const packet = this.q.latest(id, cp.version)
        if (!packet) continue
        if (cp.selection !== prevSelection) {
          prevSelection = cp.selection
          prevAnswers = Object.create(null)
        }
        const nextAnswers: Record<string, string> = Object.create(null)
        const attempts = packet.truncatedLeaves ? { ...packet.answers, ...packet.truncatedLeaves } : packet.answers
        for (const [unitKey, answer] of Object.entries(attempts)) {
          const encoded = canonicalJson(answer)
          // A leaf dropped from reuse is a new call on explicit Retry, even at identical token counts.
          if (Object.hasOwn(packet.answers, unitKey)) nextAnswers[unitKey] = encoded
          if (prevAnswers[unitKey] === encoded) continue
          capturedAttempts.add(cp.attempt)
          const recovery = {
            ...(answer.whitespaceLoop && { whitespaceLoop: answer.whitespaceLoop }),
            ...(answer.terminalWhitespace && { whitespaceLoop: 'length' }),
            ...(packet.answers['whitespace:' + unitKey]?.whitespaceLoop && { whitespaceRecovery: true }),
          }
          const outputPayload = {
            text: answer.text,
            ...recovery,
            inputTokens: answer.inputTokens,
            outputTokens: answer.outputTokens,
            ...(answer.finish ? { finish: answer.finish } : {}),
          }
          const outputDigest = createHash('sha256')
            .update(answer.text ? answer.text : canonicalJson(outputPayload))
            .digest('hex')
          const promptDigest =
            typeof answer.promptDigest === 'string' && /^[a-f0-9]{64}$/.test(answer.promptDigest)
              ? answer.promptDigest
              : undefined
          const stage =
            typeof answer.stage === 'string' && answer.stage
              ? answer.stage
              : answer.finish === 'length'
                ? 'truncated'
                : 'extraction'
          captures.push({
            id: `${cp.selection}:${cp.attempt}:v${cp.version}:${unitKey}`,
            attemptId: cp.attempt,
            selectionId: cp.selection,
            answered: true,
            invoked: true,
            descriptor: { stage, unitKey },
            inputDigest: promptDigest ?? unitKey,
            request: answer.request ?? null,
            outputDigest,
            output: {
              ...recovery,
              inputTokens: answer.inputTokens,
              outputTokens: answer.outputTokens,
              ...(answer.finish ? { finish: answer.finish } : {}),
            },
          })
        }
        prevAnswers = nextAnswers
      }
      const attemptSelection = new Map<string, string>()
      for (const cp of checkpoints) attemptSelection.set(cp.attempt, cp.selection)
      const callRows = this.q.db
        .prepare('SELECT id,attempt,answered FROM call WHERE job=? ORDER BY rowid ASC')
        .all(id)
      for (const row of callRows) {
        const answered = row.answered === 1
        const attemptId = String(row.attempt)
        if (answered && capturedAttempts.has(attemptId)) continue
        captures.push({
          id: String(row.id),
          attemptId,
          selectionId: attemptSelection.get(attemptId) ?? head.inputs.selectionId,
          answered,
          invoked: !answered,
          descriptor: { stage: 'extraction' },
          inputDigest: null,
          request: null,
          outputDigest: null,
          output: null,
        })
      }
    }
    return {
      ...summary,
      capturedAt: new Date().toISOString(),
      snapshots,
      corrections,
      plans: [] as unknown[],
      captures,
      failedCalls: [] as unknown[],
      attempts: [...attemptsSeen.values()],
    }
  }

  private documentWindow(projectId: string, sourceDocumentId: string, before?: string) {
    const owns = this.q.db
      .prepare('SELECT 1 FROM document WHERE id=? AND projectId=?')
      .get(sourceDocumentId, projectId)
    if (!owns) throw Error('invalid_source')

    const sourceRevs = this.q.db
      .prepare('SELECT id, ordinal FROM source_revision WHERE documentId=? ORDER BY ordinal ASC')
      .all(sourceDocumentId)
    const revRankById = new Map<string, number>()
    sourceRevs.forEach((r, idx) => revRankById.set(String(r.id), idx + 1))
    const latestSourceId = sourceRevs.length ? String(sourceRevs.at(-1)!.id) : null

    // Queue admission and the workspace use insertion order. Resolve the public cursor in
    // this document so equal timestamps or a backwards clock cannot move runs between pages.
    const rows = this.q.db
      .prepare(
        `SELECT j.id, j.source, j.createdAt, j.state, j.intent, j.selection, j.pendingSelection, j.version,
                s.inputs
         FROM job j
         JOIN source_revision r ON r.id = j.source
         JOIN selection s ON s.job = j.id AND s.id = j.selection
         WHERE j.project=? AND r.documentId=?
           AND (? IS NULL OR j.rowid < (
             SELECT b.rowid FROM job b JOIN source_revision br ON br.id = b.source
             WHERE b.project=j.project AND br.documentId=r.documentId AND b.id=?))
         ORDER BY j.rowid DESC
         LIMIT ?`,
      )
      .all(projectId, sourceDocumentId, before ?? null, before ?? null, DOCUMENT_HISTORY_LIMIT + 1)

    const truncated = rows.length > DOCUMENT_HISTORY_LIMIT
    const shown = rows.slice(0, DOCUMENT_HISTORY_LIMIT).map(row => {
      const inputs = JSON.parse(String(row.inputs)) as Job['inputs']
      const sourceId = String(row.source)
      return {
        id: String(row.id),
        sourceRevisionId: sourceId,
        sourceRevisionNumber: revRankById.get(sourceId) ?? 1,
        currentSource: latestSourceId !== null && sourceId === latestSourceId,
        createdAt: String(row.createdAt),
        state: String(row.state) as Job['state'],
        intent: String(row.intent) as Job['intent'],
        strategy: (inputs.strategy === 'ARTICLE' ? 'ARTICLE' : 'CATALOG') as 'ARTICLE' | 'CATALOG',
        batchExtractionId: typeof inputs.batchId === 'string' ? inputs.batchId : null,
        selectionId: String(row.selection),
        pendingSelectionId: row.pendingSelection == null ? null : String(row.pendingSelection),
        version: Number(row.version),
      }
    })
    return { truncated, shown }
  }

  /** Match Studio's loadDocumentExtractions across every source revision. A later edit can make
   * the live result unreviewed without invalidating the explicit result/decision pair. */
  latestReviewedByDocument(projectId: string, extractionSchemaId: string) {
    const rows = this.q.db.prepare(`
      SELECT documentId, extractionId, sourceRevisionId, version, revision FROM (
        SELECT r.documentId, j.id AS extractionId, j.source AS sourceRevisionId, f.version, f.revision,
          row_number() OVER (PARTITION BY r.documentId
            ORDER BY f.rowid DESC) AS position
        FROM finalization f JOIN job j ON j.id=f.job
        JOIN checkpoint c ON c.job=f.job AND c.version=f.version
        JOIN selection s ON s.job=f.job AND s.id=c.selection
        JOIN schema_revision sr ON sr.id=s.inputs->>'schemaRevisionId' AND sr.projectId=j.project
        JOIN source_revision r ON r.id=j.source
        JOIN document d ON d.id=r.documentId AND d.projectId=j.project
        WHERE j.project=? AND sr.extractionSchemaId=?
      ) WHERE position=1`).all(projectId, extractionSchemaId)
    return new Map(rows.map(row => [String(row.documentId), {
      extractionId: String(row.extractionId),
      sourceRepresentationRevisionId: String(row.sourceRevisionId),
      finalizedReview: { snapshotVersion: Number(row.version), feedbackVersion: Number(row.revision) },
    }]))
  }

  documentHistory(projectId: string, sourceDocumentId: string, before?: string): DocumentHistory {
    const { truncated, shown } = this.documentWindow(projectId, sourceDocumentId, before)
    if (!shown.length) return documentHistoryResponseSchema.parse({ truncated, extractions: [] })

    const ids = shown.map(r => r.id)
    const placeholders = ids.map(() => '?').join(',')

    const selRows = this.q.db
      .prepare(
        `SELECT s.job, s.id, sr.id AS schemaRevisionId, sr.revisionNumber, t.name AS templateName
         FROM selection s
         JOIN schema_revision sr ON sr.id = json_extract(s.inputs, '$.schemaRevisionId')
         JOIN extraction_schema t ON t.id=sr.extractionSchemaId AND t.projectId=?
         WHERE s.job IN (${placeholders})`,
      )
      .all(projectId, ...ids)
    const selMap = new Map<string, { schemaRevisionId: string; revisionNumber: number; templateName: string }>()
    for (const r of selRows) {
      selMap.set(`${String(r.job)}:${String(r.id)}`, {
        schemaRevisionId: String(r.schemaRevisionId),
        revisionNumber: Number(r.revisionNumber),
        templateName: String(r.templateName),
      })
    }

    const cpRows = this.q.db
      .prepare(`SELECT DISTINCT job, selection FROM checkpoint WHERE job IN (${placeholders})`)
      .all(...ids)
    const publishedByJob = new Map<string, Set<string>>()
    for (const r of cpRows) {
      const jobId = String(r.job)
      let set = publishedByJob.get(jobId)
      if (!set) publishedByJob.set(jobId, (set = new Set()))
      set.add(String(r.selection))
    }

    const finRows = this.q.db
      .prepare(
        `SELECT job, version, revision, createdAt FROM finalization
         WHERE job IN (${placeholders}) ORDER BY rowid DESC`,
      )
      .all(...ids)
    const finsByJob = new Map<string, Array<{ snapshotVersion: number; feedbackVersion: number; createdAt: string }>>()
    for (const r of finRows) {
      const jobId = String(r.job)
      let list = finsByJob.get(jobId)
      if (!list) finsByJob.set(jobId, (list = []))
      list.push({
        snapshotVersion: Number(r.version),
        feedbackVersion: Number(r.revision),
        createdAt: String(r.createdAt),
      })
    }

    const extractions = shown.map(row => {
      const revisions = historyRevisions(row, publishedByJob.get(row.id) ?? [],
        selectionId => selMap.get(`${row.id}:${selectionId}`))
      return {
        extractionId: row.id,
        createdAt: row.createdAt,
        status: durableStatusOf({ state: row.state, intent: row.intent }),
        strategy: row.strategy,
        batchExtractionId: row.batchExtractionId,
        sourceRevisionNumber: row.sourceRevisionNumber,
        currentSource: row.currentSource,
        ...revisions,
        finalizations: finsByJob.get(row.id) ?? [],
      }
    })
    return documentHistoryResponseSchema.parse({ truncated, extractions })
  }

  /**
   * Value history includes whole-value decisions only (ADR 0049).
   */
  valueHistory(
    projectId: string,
    sourceDocumentId: string,
    anchorExtractionId: string,
    valueId: string,
    before?: string,
  ): ValueHistory {
    const { truncated, shown } = this.documentWindow(projectId, sourceDocumentId, before)
    const anchorRow = this.q.db
      .prepare(
        `SELECT j.source FROM job j
         JOIN source_revision r ON r.id = j.source
         WHERE j.id=? AND j.project=? AND r.documentId=?`,
      )
      .get(anchorExtractionId, projectId, sourceDocumentId)
    if (!anchorRow) throw Error('unknown_extraction')
    const anchorSourceId = String(anchorRow.source)

    const { same, untraceableRevisions } = valueHistoryWindow(shown, anchorSourceId, row => row.sourceRevisionId)

    const latestFeedback = this.projectFeedbackVersion(projectId)
    const revision = this.q.db.prepare(`SELECT r.revisionNumber, t.name FROM schema_revision r
      JOIN extraction_schema t ON t.id=r.extractionSchemaId AND t.projectId=? WHERE r.id=?`)

    let unmatched = 0
    const readings: ValueHistory['readings'] = []
    for (const row of same) {
      if (row.version === 0) {
        unmatched++
        continue
      }
      const { values } = this.snapshotValues(row.id, row.version)
      const value = values.find(v => v.id === valueId)
      if (!value) {
        unmatched++
        continue
      }
      const revRow = revision.get(projectId, value.schemaRevisionId)
      const revisionNumber = revRow ? Number(revRow.revisionNumber) : 1
      // Whole-value decisions only (slot === '[]', ADR 0049).
      const wholeCorrections = this.loadCorrectionsUpTo(row.id, latestFeedback, valueId).filter(
        c => c.slot === '[]',
      )
      const latestWhole = wholeCorrections.at(-1) ?? null
      readings.push({
        extractionId: row.id,
        createdAt: row.createdAt,
        status: durableStatusOf({ state: row.state, intent: row.intent }),
        snapshotVersion: row.version,
        ...historyReading(value, revisionNumber, latestWhole, legacyMatch(latestWhole, value), revRow ? String(revRow.name) : undefined),
      })
    }

    return valueHistoryResponseSchema.parse({
      truncated,
      ...(truncated ? { nextBefore: shown.at(-1)!.id } : {}),
      untraceableRevisions,
      unmatched,
      readings,
    })
  }

  feedback(projectId: string, targetId?: string, selectionId?: string) {
    if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) {
      throw Error('unknown_project')
    }
    if (selectionId && !targetId) throw Error('invalid_request')
    let targetFields: readonly SchemaNode[] | undefined
    if (targetId) {
      let target: Job
      try {
        target = this.q.get(targetId)
      } catch {
        throw Error('unknown_extraction')
      }
      if (target.inputs.projectId !== projectId) throw Error('unknown_extraction')
      const sel = this.q.selection(targetId, selectionId ?? target.inputs.selectionId)
      if (!sel) throw Error('unknown_extraction')
      targetFields = parseSavedSchemaDefinition(sel.inputs.schema).schemaNodes
    }
    const compatibility = feedbackCompatibility(targetFields)

    const rows = this.q.db
      .prepare(
        `SELECT c.id, c.project, c.revision, c.job, c.version, c.valueId, c.valueRevision,
                c.slot, c.digest, c.decision, c.included, c.candidate, c.createdAt, r.documentId AS sourceDocumentId
         FROM correction c
         JOIN job j ON j.id = c.job
         LEFT JOIN source_revision r ON r.id = j.source
         WHERE c.project=?
         ORDER BY c.revision DESC`,
      )
      .all(projectId)

    const newest = new Map<string, number>()
    const result: Array<Record<string, unknown>> = []
    for (const row of rows) {
      const jobId = String(row.job)
      const valId = String(row.valueId)
      const valRev = Number(row.valueRevision)
      const key = `${jobId}:${valId}`
      if (!newest.has(key)) newest.set(key, valRev)
      if (String(row.slot) !== '[]') continue
      const decision = JSON.parse(String(row.decision)) as Decision
      if (decision.approvedCells !== undefined) continue
      const candidate = asStoredCandidate(row.candidate)
      const reviewRevision = newest.get(key)!
      result.push({
        id: String(row.id),
        projectId: String(row.project),
        extractionId: jobId,
        sourceDocumentId: row.sourceDocumentId == null ? null : String(row.sourceDocumentId),
        valueId: valId,
        revision: valRev,
        feedbackVersion: Number(row.revision),
        snapshotVersion: Number(row.version),
        included: row.included === 1,
        createdAt: String(row.createdAt),
        decision,
        candidate,
        active: valRev === reviewRevision,
        reviewRevision,
        targetCompatibility: compatibility(candidate),
      })
    }
    return result
  }

  setFeedbackIncluded(
    projectId: string,
    input: { id: string; expectedRevision: number; included: boolean },
  ) {
    const rows = this.feedback(projectId)
    const selected = rows.find(c => c.id === input.id)
    if (!selected) throw Error('unknown_extraction')
    const decision = selected.decision as Decision
    const candidate = selected.candidate as StoredCandidate | null
    if (input.included && (!candidate || !candidate.sourceContext)) throw Error('invalid_edit')
    let preservedContext: Record<string, unknown> | undefined
    if (candidate?.sourceContext) {
      try {
        preservedContext = JSON.parse(candidate.sourceContext) as Record<string, unknown>
      } catch {
        /* ignore */
      }
    }
    return this.saveCorrection(
      String(selected.extractionId),
      String(selected.valueId),
      {
        expectedRevision: input.expectedRevision,
        snapshotVersion: Number(selected.snapshotVersion),
        action: decision.action,
        ...(Object.hasOwn(decision, 'value') ? { value: decision.value } : {}),
        ...(decision.choices ? { choices: decision.choices } : {}),
        evidence: decision.evidence ?? [],
        included: input.included,
      },
      preservedContext,
      { omitCandidate: !candidate, omitSourceContext: candidate !== null && !candidate.sourceContext },
    )
  }

  comparePages(extractionIds: readonly string[]) {
    const unique = [...new Set(extractionIds)]
    if (unique.length > COMPARE_PAGES_LIMIT) throw Error('invalid_request')
    const out: Record<string, ReturnType<DurableStore['page']>> = {}
    for (const id of unique) {
      try {
        const head = this.q.get(id)
        out[id] = this.page(
          id,
          {
            snapshotVersion: head.version,
            offset: 0,
          },
          { unbounded: true },
        )
      } catch (err) {
        if (err instanceof Error && err.message === 'unknown_extraction') continue
        throw err
      }
    }
    return out
  }
}
