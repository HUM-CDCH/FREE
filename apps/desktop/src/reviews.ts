import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { durableCellApprovalSchema, durableCorrectionSchema, durableValueSchema,
  type DurableValue, type ResultPath } from 'extraction/durable-contract'
import { isRecord, schemaNodesToZod, schemaPathNames } from 'extraction/schema'
import { cellNode, tableCellReview, type CellEdit } from 'extraction/table-cell-review'
import type { DurableExportValue } from 'extraction-result-export'
import {
  CELLS_SLOT,
  computeCutDigestFromDb,
  fieldMeaning,
  legacyValueDigest,
  modelDigest,
  projectEvidenceLink,
  stableJson,
  stripDisplayEvidence,
} from './durable-helpers.ts'
import type { Queue } from './queue.ts'

export { CELLS_SLOT }

const command = z.strictObject({
  action: durableCorrectionSchema.shape.action,
  path: durableCellApprovalSchema.shape.path,
  choices: durableCorrectionSchema.shape.choices,
  value: z.unknown().optional(),
})
export type Decision = {
  action: 'APPROVED' | 'EDITED' | 'REJECTED' | 'PENDING'
  value?: unknown
  path?: ResultPath
  choices?: unknown[]
  approvedCells?: ResultPath[]
  editedCells?: CellEdit[]
  evidence?: { anchorId: string; occurrenceIds: string[] }[]
  included?: boolean
  expectedRevision?: number
  snapshotVersion?: number
}
type Saved = { version: number; revision: number; valueRevision: number; decision: Decision; digest: string }
type Reviewed = DurableValue & DurableExportValue
export type PageProvenance = {
  model: string
  provider: string
  baseUrl: string
  strategy: 'ARTICLE' | 'CATALOG'
  schemaRevisionId: string
}
export type Page = {
  version: number
  revision: number
  finalized: boolean
  remaining: number
  values: Reviewed[]
  decisionRevisions?: Record<string, number>
  provenance?: PageProvenance
}

// Each edit adds one row, even on large tables. Whole-value decisions use slot '[]', atomic snapshot-scoped cell
// snapshots use slot '__cells__', and legacy v4 single-cell rows use the relative path JSON.
export const tables = `
CREATE TABLE IF NOT EXISTS correction(
  project TEXT, revision INTEGER, id TEXT UNIQUE NOT NULL,
  job TEXT NOT NULL, version INTEGER NOT NULL, valueId TEXT NOT NULL,
  valueRevision INTEGER NOT NULL,
  slot TEXT NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL CHECK(json_valid(decision)),
  included INTEGER NOT NULL DEFAULT 0 CHECK(included IN (0,1)),
  candidate TEXT CHECK(candidate IS NULL OR json_valid(candidate)),
  createdAt TEXT NOT NULL,
  PRIMARY KEY(project,revision), FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS corrected_values ON correction(job,valueId,slot,revision);
CREATE INDEX IF NOT EXISTS corrected_value_revisions ON correction(job,valueId,valueRevision);
CREATE TABLE IF NOT EXISTS finalization(
  job TEXT, version INTEGER, revision INTEGER,
  id TEXT UNIQUE NOT NULL,
  decisionDigest TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  PRIMARY KEY(job,version,revision),
  FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS review_limit(
  job TEXT, version INTEGER, revision INTEGER NOT NULL, PRIMARY KEY(job,version),
  FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE TRIGGER IF NOT EXISTS seal_review AFTER INSERT ON checkpoint WHEN new.version>1 BEGIN
  INSERT INTO review_limit SELECT new.job,new.version-1,coalesce(max(revision),0)
    FROM correction WHERE project=(SELECT project FROM job WHERE id=new.job);
END;
`

export function buildCandidate(
  id: string,
  value: DurableValue,
  decision: { value?: unknown; evidence?: readonly { anchorId: string; occurrenceIds: string[] }[] },
  sourceRevisionId: string,
  context?: Record<string, unknown>,
  options?: { omitSourceContext?: boolean },
) {
  const evidence = decision.evidence ?? []
  return {
    id,
    fieldId: value.fieldId,
    meaning: fieldMeaning(value.node),
    node: value.node,
    modelDigest: modelDigest(value),
    value: decision.value ?? null,
    sourceContext: options?.omitSourceContext
      ? null
      : stableJson({
          ...(context ?? {
            modelEvidence: stripDisplayEvidence(value.evidence),
            modelGrounding: value.grounding,
          }),
          sourceRevisionId,
          recordId: value.recordId,
          modelValue: value.modelValue,
        }),
    grounded: evidence.length > 0,
  }
}

function project(value: DurableValue, _pageVersion: number, rows?: readonly (Saved & { slot: string })[]): Reviewed {
  const links = value.evidence.map(({ anchorId, producer }) => projectEvidenceLink(producer, anchorId))
  let approvedCells: ResultPath[] = []
  let editedCells: CellEdit[] = []
  let correction: Reviewed['correction'] = null
  let historicalCorrection: Saved | null = null
  if (rows && rows.length > 0) {
    const identity = legacyValueDigest(value)
    const legacyApproved = new Map<string, ResultPath>()
    const legacyEdited = new Map<string, CellEdit>()
    let hasCellSnapshot = false
    for (const saved of rows) {
      if (saved.slot === CELLS_SLOT) {
        if (identity !== saved.digest) {
          historicalCorrection = saved
          continue
        }
        const rebase = (p: readonly (string | number)[]): ResultPath =>
          p.length > value.path.length && p[0] === 'records' && p[2] === value.path[2] && p[1] !== value.path[1]
            ? [p[0], value.path[1]!, ...p.slice(2)]
            : [...p]
        hasCellSnapshot = true
        legacyApproved.clear()
        legacyEdited.clear()
        approvedCells = (saved.decision.approvedCells ?? []).map(rebase)
        editedCells = (saved.decision.editedCells ?? []).map(e => ({ ...e, path: rebase(e.path) }))
        if (saved.decision.action !== 'PENDING') {
          correction = saved
        } else {
          correction = null
        }
      } else if (saved.slot === '[]') {
        if (saved.decision.action === 'PENDING') {
          correction = null
          historicalCorrection = null
          hasCellSnapshot = false
          approvedCells = []
          editedCells = []
          legacyApproved.clear()
          legacyEdited.clear()
        } else if (identity !== saved.digest) {
          historicalCorrection = saved
          correction = null
        } else {
          correction = saved
          if (saved.decision.action !== 'APPROVED') {
            hasCellSnapshot = false
            approvedCells = []
            editedCells = []
            legacyApproved.clear()
            legacyEdited.clear()
          }
        }
      } else {
        if (saved.decision.action === 'PENDING') {
          legacyApproved.delete(saved.slot)
          legacyEdited.delete(saved.slot)
          if (hasCellSnapshot) {
            const target = [...value.path, ...JSON.parse(saved.slot)]
            approvedCells = approvedCells.filter(p => !isDeepStrictEqual(p, target))
            editedCells = editedCells.filter(e => !isDeepStrictEqual(e.path, target))
          }
        } else if (identity !== saved.digest) {
          historicalCorrection = saved
        } else {
          const path = [...value.path, ...JSON.parse(saved.slot)]
          if (saved.decision.action === 'APPROVED') {
            legacyEdited.delete(saved.slot)
            legacyApproved.set(saved.slot, path)
            if (hasCellSnapshot) {
              editedCells = editedCells.filter(e => !isDeepStrictEqual(e.path, path))
              if (!approvedCells.some(p => isDeepStrictEqual(p, path))) approvedCells.push(path)
            }
          } else {
            legacyApproved.delete(saved.slot)
            const edit = { path, value: saved.decision.value as CellEdit['value'] }
            legacyEdited.set(saved.slot, edit)
            if (hasCellSnapshot) {
              approvedCells = approvedCells.filter(p => !isDeepStrictEqual(p, path))
              editedCells = [...editedCells.filter(e => !isDeepStrictEqual(e.path, path)), edit]
            }
          }
        }
      }
    }
    if (!hasCellSnapshot) {
      approvedCells = [...legacyApproved.values()]
      editedCells = [...legacyEdited.values()]
    }
    const count = approvedCells.length + editedCells.length
    if (count) {
      const cells = tableCellReview(value)
      if (cells.wholeValue && count === cells.paths.length) correction = { decision: { action: 'APPROVED' } }
    }
  }
  return { ...value, links, correction, approvedCells, editedCells, historicalCorrection }
}

function validate(value: Reviewed, input: Decision) {
  const decision = command.parse(input)
  const { action, path, choices } = decision
  if (value.processing !== 'saved' && !(value.processing === 'absent' && (action === 'EDITED' || action === 'PENDING')))
    throw Error('Value cannot be reviewed')
  if ((action === 'EDITED') !== Object.hasOwn(decision, 'value')) throw Error('Invalid edit')
  if (choices && (path || action !== 'APPROVED' || !value.disagreement)) throw Error('Invalid choices')

  const approved = value.approvedCells ?? [], edited = value.editedCells ?? []
  const relative = path?.slice(value.path.length) ?? []
  if (path) {
    if (action === 'REJECTED' || !tableCellReview(value).paths.some(p => isDeepStrictEqual(path, p)))
      throw Error('Choose a populated table cell')
    if (value.correction && !approved.length && !edited.length) throw Error('Undo whole decision first')
    const hasApproval = approved.some(p => isDeepStrictEqual(p, path))
    const hasEdit = edited.some(e => isDeepStrictEqual(e.path, path))
    if (action === 'PENDING' ? !hasEdit && !hasApproval : hasApproval || hasEdit && action === 'APPROVED')
      throw Error('Conflicting cell decision')
    if (action === 'EDITED') {
      const original = relative.reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], value.modelValue)
      if (decision.value === original) throw Error('Approve unchanged cell')
    }
  } else {
    if (approved.length || edited.length) throw Error('Undo cell decisions first')
    if (action === 'PENDING' && !value.correction) throw Error('No decision to undo')
    if (action === 'APPROVED' && value.disagreement) {
      if (!choices || choices.length !== value.disagreement.length) throw Error('Choose every reading')
      let resolved = structuredClone(value.modelValue)
      for (const entry of value.disagreement) {
        const choice = choices.find(c => isDeepStrictEqual(c.path, entry.path))
        const names = schemaPathNames(value.node, entry.path)
        if (!choice || !names || !entry.alternatives.some(a => isDeepStrictEqual(a.value, choice.value)))
          throw Error('Unknown reading')
        if (!names.length) resolved = choice.value
        else {
          const parent = names.slice(0, -1).reduce<unknown>((obj, name) => isRecord(obj) ? obj[name] : undefined, resolved)
          if (!isRecord(parent)) throw Error('Invalid reading path')
          parent[names.at(-1)!] = choice.value
        }
      }
      decision.value = resolved
    }
  }
  if (action === 'EDITED' || choices) {
    const node = cellNode(value.node, relative)
    if (!node || decision.value == null || typeof decision.value === 'string' && !decision.value.trim() ||
        !schemaNodesToZod([node]).safeParse({ [node.name]: decision.value }).success) throw Error('Invalid edit')
  }
  return { decision, slot: JSON.stringify(relative) }
}

export class Reviews {
  private readonly q: Queue
  constructor(q: Queue) {
    this.q = q
    q.write(() => q.db.exec(tables))
  }

  private revision(project: string) {
    return Number(
      this.q.db
        .prepare(
          `SELECT max(
            coalesce((SELECT max(revision) FROM correction WHERE project=?), 0),
            coalesce((SELECT max(f.revision) FROM finalization f JOIN job j ON j.id=f.job WHERE j.project=?), 0),
            coalesce((SELECT max(rl.revision) FROM review_limit rl JOIN job j ON j.id=rl.job WHERE j.project=?), 0)
          ) AS n`,
        )
        .get(project, project, project)!.n,
    )
  }

  private valueRevision(job: string, valueId: string) {
    return Number(
      this.q.db.prepare('SELECT coalesce(max(valueRevision),0) AS n FROM correction WHERE job=? AND valueId=?').get(job, valueId)!.n,
    )
  }

  read(job: string, version?: number, revision?: number): Page {
    const { db } = this.q
    const head = this.q.get(job)
    version ??= head.version
    if (!Number.isSafeInteger(version) || version < 0 || version > head.version || !version && head.version)
      throw Error('Unknown result version')
    const limit = version < head.version && db.prepare('SELECT revision FROM review_limit WHERE job=? AND version=?').get(job, version)
    const maxFinAtVersion = version < head.version
      ? Number(db.prepare('SELECT coalesce(max(revision),0) AS n FROM finalization WHERE job=? AND version=?').get(job, version)!.n)
      : 0
    const latest = limit ? Math.max(Number(limit.revision), maxFinAtVersion) : this.revision(head.inputs.projectId)
    revision ??= latest
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > latest) throw Error('Unknown decision version')
    const changes = new Map<string, (Saved & { slot: string })[]>()
    const maxRevisions = new Map<string, number>()
    const selected = db.prepare(`SELECT valueId,slot,version,revision,valueRevision,digest,decision
      FROM correction WHERE job=? AND version<=? AND revision<=? ORDER BY revision ASC`)
    for (const row of selected.iterate(job, version, revision)) {
      const id = String(row.valueId)
      const rev = Number(row.revision)
      if (rev > (maxRevisions.get(id) ?? 0)) maxRevisions.set(id, rev)
      let list = changes.get(id)
      if (!list) changes.set(id, list = [])
      list.push({
        slot: String(row.slot),
        version: Number(row.version),
        revision: rev,
        valueRevision: Number(row.valueRevision),
        digest: String(row.digest),
        decision: JSON.parse(String(row.decision)),
      })
    }
    const raw = this.q.latest(job, version)?.snapshot.values ?? []
    const values = durableValueSchema.array().parse(raw).map(value => project(value, version, changes.get(value.id)))
    const remaining = values.filter(v => v.processing === 'saved' && !v.correction).length
    const finalized = !!db.prepare(`SELECT 1 FROM finalization
      WHERE job=? AND version=?
        AND revision >= coalesce((SELECT max(revision) FROM correction WHERE job=? AND version<=? AND revision<=?), 0)
        AND revision <= ?`)
      .get(job, version, job, version, revision, revision)
    const decisionRevisions: Record<string, number> = Object.fromEntries(maxRevisions)
    const selRow = version > 0
      ? db.prepare('SELECT inputs FROM selection WHERE job=? AND id=?').get(job, this.q.selectionAt(job, version))
      : undefined
    const selInputs: Record<string, unknown> = selRow ? JSON.parse(String(selRow.inputs)) : head.inputs
    const target = isRecord(selInputs.target) ? selInputs.target : undefined
    const provenance: PageProvenance = {
      model: typeof target?.model === 'string' ? target.model : typeof selInputs.model === 'string' ? selInputs.model : '',
      provider: typeof target?.provider === 'string' ? target.provider : '',
      baseUrl: typeof target?.baseUrl === 'string' ? target.baseUrl : '',
      strategy: selInputs.strategy === 'ARTICLE' ? 'ARTICLE' : 'CATALOG',
      schemaRevisionId: typeof selInputs.schemaRevisionId === 'string' ? selInputs.schemaRevisionId : '',
    }
    return { version, revision, values, remaining, finalized, decisionRevisions, provenance }
  }

  private current(job: string, version: number, revision: number) {
    const head = this.q.get(job)
    if (!version || head.version !== version || this.revision(head.inputs.projectId) !== revision)
      throw Error('Review changed')
    return head
  }

  decide(
    job: string,
    version: number,
    expectedRevision: number,
    valueId: string,
    decision: Decision,
    options?: { omitSourceContext?: boolean; omitCandidate?: boolean },
  ): Page {
    const value = this.read(job, version, expectedRevision).values.find(v => v.id === valueId)
    if (!value) throw Error('Unknown value')
    const valid = validate(value, decision)
    const identity = legacyValueDigest(value)
    const omitCandidate = options?.omitCandidate === true
    const omitSourceContext = options?.omitSourceContext === true
    this.q.write(() => {
      const { inputs } = this.current(job, version, expectedRevision)
      const id = randomUUID()
      const nextValRev = this.valueRevision(job, valueId) + 1
      const included = !omitCandidate && !omitSourceContext && valid.slot === '[]' && valid.decision.action === 'EDITED' ? 1 : 0
      const candidate = omitCandidate
        ? null
        : buildCandidate(id, value, valid.decision, inputs.sourceRevisionId, undefined, { omitSourceContext })
      const now = new Date().toISOString()
      this.q.db.prepare(`INSERT INTO correction(
        project,revision,id,job,version,valueId,valueRevision,slot,digest,decision,included,candidate,createdAt
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        inputs.projectId,
        expectedRevision + 1,
        id,
        job,
        version,
        valueId,
        nextValRev,
        valid.slot,
        identity,
        JSON.stringify(valid.decision),
        included,
        candidate ? JSON.stringify(candidate) : null,
        now,
      )
    })
    return this.read(job, version, expectedRevision + 1)
  }

  finalize(job: string, version: number, expectedRevision: number): Page {
    const page = this.read(job, version, expectedRevision)
    if (page.remaining) throw Error('Unreviewed values')
    const valuesById = new Map(page.values.map(v => [v.id, v]))
    this.q.write(() => {
      const { state } = this.current(job, version, expectedRevision)
      if (state !== 'complete' && state !== 'stopped') throw Error('Extraction not drained')
      const decisionDigest = computeCutDigestFromDb(this.q.db, job, version, expectedRevision, valuesById)
      const now = new Date().toISOString()
      this.q.db.prepare(
        'INSERT OR IGNORE INTO finalization(job,version,revision,id,decisionDigest,createdAt) VALUES(?,?,?,?,?,?)',
      ).run(job, version, expectedRevision, randomUUID(), decisionDigest, now)
    })
    return { ...page, finalized: true }
  }
}
