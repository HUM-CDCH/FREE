import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { durableCellApprovalSchema, durableCorrectionSchema, durableValueSchema,
  type DurableValue, type ResultPath } from 'extraction/durable-contract'
import { isRecord, schemaNodesToZod, schemaPathNames } from 'extraction/schema'
import { cellNode, tableCellReview, type CellEdit } from 'extraction/table-cell-review'
import type { DurableExportValue } from 'extraction-result-export'
import type { Queue } from './queue.ts'

const command = z.strictObject({
  action: durableCorrectionSchema.shape.action,
  path: durableCellApprovalSchema.shape.path,
  choices: durableCorrectionSchema.shape.choices,
  value: z.unknown().optional(),
})
export type Decision = { action: 'APPROVED' | 'EDITED' | 'REJECTED' | 'PENDING'; value?: unknown; path?: ResultPath; choices?: unknown[] }
type Saved = { version: number; revision: number; decision: Decision; digest: string }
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

// Each edit adds one row, even on large tables. The path is relative to the stable value.
export const tables = `
CREATE TABLE IF NOT EXISTS correction(
  project TEXT, revision INTEGER, job TEXT NOT NULL, version INTEGER NOT NULL, valueId TEXT NOT NULL,
  slot TEXT NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL CHECK(json_valid(decision)),
  PRIMARY KEY(project,revision), FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS corrected_values ON correction(job,valueId,slot,revision);
CREATE TABLE IF NOT EXISTS finalization(
  job TEXT, version INTEGER, revision INTEGER, PRIMARY KEY(job,version,revision),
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

// Queue delivers canonical object keys. Locations and the order of competing readings may change.
function digest(value: DurableValue) {
  const readings = value.disagreement?.map(entry => JSON.stringify([entry.path,
    entry.alternatives.map(a => JSON.stringify(a.value)).sort()])).sort()
  return createHash('sha256').update(JSON.stringify([value.recordId, value.fieldId,
    value.node, value.processing, value.modelValue, readings])).digest('hex')
}

function project(value: DurableValue, changes?: Map<string, Saved>): Reviewed {
  const links = value.evidence.map(({ anchorId, producer }) => ({ evidenceAnchorId: anchorId, resultPath: producer.path }))
  const approvedCells: ResultPath[] = [], editedCells: CellEdit[] = []
  let correction: Reviewed['correction'] = null
  let historicalCorrection: Saved | null = null
  if (changes) {
    const identity = digest(value)
    for (const [slot, saved] of changes) {
      if (saved.decision.action === 'PENDING') continue
      if (identity !== saved.digest) {
        historicalCorrection = saved
      } else if (slot === '[]') {
        correction = saved
      } else {
        const path = [...value.path, ...JSON.parse(slot)]
        if (saved.decision.action === 'APPROVED') approvedCells.push(path)
        else editedCells.push({ path, value: saved.decision.value as CellEdit['value'] })
      }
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
    return Number(this.q.db.prepare('SELECT coalesce(max(revision),0) AS n FROM correction WHERE project=?').get(project)!.n)
  }

  read(job: string, version?: number, revision?: number): Page {
    const { db } = this.q
    const head = this.q.get(job)
    version ??= head.version
    if (!Number.isSafeInteger(version) || version < 0 || version > head.version || !version && head.version)
      throw Error('Unknown result version')
    const limit = version < head.version && db.prepare('SELECT revision FROM review_limit WHERE job=? AND version=?').get(job, version)
    const latest = limit ? Number(limit.revision) : this.revision(head.inputs.projectId)
    revision ??= latest
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > latest) throw Error('Unknown decision version')
    const changes = new Map<string, Map<string, Saved>>()
    const maxRevisions = new Map<string, number>()
    // SQLite returns the row owning the unique maximum revision within each value and cell.
    const selected = db.prepare(`SELECT valueId,slot,version,max(revision) AS revision,digest,decision
      FROM correction WHERE job=? AND version<=? AND revision<=? GROUP BY valueId,slot ORDER BY revision`)
    for (const row of selected.iterate(job, version, revision)) {
      const id = String(row.valueId)
      const rev = Number(row.revision)
      if (rev > (maxRevisions.get(id) ?? 0)) maxRevisions.set(id, rev)
      let cells = changes.get(id)
      if (!cells) changes.set(id, cells = new Map())
      cells.set(String(row.slot), { version: Number(row.version), revision: rev,
        digest: String(row.digest), decision: JSON.parse(String(row.decision)) })
    }
    const raw = this.q.latest(job, version)?.snapshot.values ?? []
    const values = durableValueSchema.array().parse(raw).map(value => project(value, changes.get(value.id)))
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

  decide(job: string, version: number, expectedRevision: number, valueId: string, decision: Decision): Page {
    const value = this.read(job, version, expectedRevision).values.find(v => v.id === valueId)
    if (!value) throw Error('Unknown value')
    const valid = validate(value, decision)
    const identity = digest(value)
    this.q.write(() => {
      const { inputs } = this.current(job, version, expectedRevision)
      this.q.db.prepare('INSERT INTO correction VALUES(?,?,?,?,?,?,?,?)')
        .run(inputs.projectId, expectedRevision + 1, job, version, valueId, valid.slot, identity, JSON.stringify(valid.decision))
    })
    return this.read(job, version, expectedRevision + 1)
  }

  finalize(job: string, version: number, expectedRevision: number): Page {
    const page = this.read(job, version, expectedRevision)
    if (page.remaining) throw Error('Unreviewed values')
    this.q.write(() => {
      const { state } = this.current(job, version, expectedRevision)
      if (state !== 'complete' && state !== 'stopped') throw Error('Extraction not drained')
      this.q.db.prepare('INSERT OR IGNORE INTO finalization VALUES(?,?,?)').run(job, version, expectedRevision)
    })
    return { ...page, finalized: true }
  }
}
