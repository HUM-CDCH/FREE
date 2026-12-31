import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { fixture, definition } from './archive.mts'
import { DefinitionStore, MAX_SCHEMA_DEFINITION_BYTES, parseDraft, validateExecutableDefinition } from '../src/definition.ts'
import { directory } from '../src/directory.ts'
import { Reviews } from '../src/reviews.ts'
import { DurableStore } from '../src/durable.ts'

const first = {
  id: 'a',
  name: 'id',
  type: 'string',
  recordIdentity: true,
  description: 'Unique',
  descriptionSource: 'suggested',
} as const

const nested = {
  recordScope: 'records' as const,
  recordDescription: '  Book ',
  schemaNodes: [
    first,
    { id: 'b', name: 'chapter', type: 'object' as const, children: [{ id: 'b1', name: 'id', type: 'integer' as const }] },
    { id: 'c', name: 'pages', type: 'array' as const, children: [{ id: 'c1', name: 'id', type: 'string' as const }] },
    { id: 'd', name: 'tags', type: 'array' as const, itemType: 'integer' as const },
    { id: 'e', name: 'status', type: 'string' as const, allowedValues: ['open', 'closed'] },
    { id: 'f', name: 'source_file', type: 'string' as const, valueSource: 'source-filename' as const },
    { id: 'g', name: 'total', type: 'number' as const, evidencePolicy: 'derived' as const, calculation: 'sum' as const },
  ],
}

test('parseDraft preserves rich metadata, allows WIP drafts, is immutable, and trims names', () => {
  const orig = structuredClone(nested)
  assert.deepEqual(parseDraft(definition), definition)
  assert.deepEqual(parseDraft(nested), { ...nested, recordDescription: 'Book' })
  assert.deepEqual(nested, orig)

  const normalized = parseDraft({ ...nested, schemaNodes: [{ ...first, name: '  id  ' }] })
  assert.deepEqual(normalized.schemaNodes, [first])

  // WIP drafts are accepted: null or omitted recordScope, empty schemaNodes, empty container children, duplicate siblings
  assert.deepEqual(parseDraft({ recordDescription: 'Draft', schemaNodes: [] }), {
    recordDescription: 'Draft',
    schemaNodes: [],
    recordScope: null,
  })
  assert.deepEqual(
    parseDraft({ recordScope: null, recordDescription: 'Draft', schemaNodes: [{ id: 'g', name: 'group', type: 'object', children: [] }] }),
    { recordScope: null, recordDescription: 'Draft', schemaNodes: [{ id: 'g', name: 'group', type: 'object', children: [] }] },
  )
  assert.equal(
    parseDraft({
      recordScope: 'document',
      recordDescription: 'Draft',
      schemaNodes: [
        { id: 'f1', name: 'title', type: 'string' },
        { id: 'f2', name: 'title', type: 'string' },
      ],
    }).schemaNodes.length,
    2,
  )
})

for (const [i, raw] of [
  null,
  {},
  [],
  { ...definition, recordDescription: ' ' },
  { ...definition, x: 1 },
  { ...definition, schemaNodes: [{ ...first, id: ' ' }] },
  { ...definition, schemaNodes: [{ ...first, name: ' ' }] },
  { ...definition, schemaNodes: [first, { id: 'a', name: 'year', type: 'string' }] },
  { ...definition, schemaNodes: [first, { id: 'r', name: 'nest', type: 'object', children: [{ id: 'a', name: 'ok', type: 'number' }] }] },
].entries()) {
  test('parseDraft rejects structurally invalid draft ' + i, () =>
    assert.throws(() => parseDraft(raw), /invalid_schema/),
  )
}

test('validateExecutableDefinition enforces recordScope, leaf fields, non-empty groups, unique names, and forbidden keys', () => {
  assert.deepEqual(validateExecutableDefinition(definition), definition)
  assert.throws(() => validateExecutableDefinition(nested), /invalid_extraction_method/)
  const article = { ...nested, recordScope: 'document' as const }
  assert.deepEqual(validateExecutableDefinition(article), { ...article, recordDescription: 'Book' })
  const catalog = { ...nested, schemaNodes: nested.schemaNodes.slice(0, -1) }
  assert.deepEqual(validateExecutableDefinition(catalog), { ...catalog, recordDescription: 'Book' })

  assert.throws(() => validateExecutableDefinition({ ...definition, recordScope: null }), /missing_scope/)
  assert.throws(() => validateExecutableDefinition({ ...definition, schemaNodes: [] }), /invalid_schema/)
  assert.throws(
    () => validateExecutableDefinition({ ...definition, schemaNodes: [{ id: 'g', name: 'group', type: 'object', children: [] }] }),
    /invalid_schema/,
  )
  assert.throws(
    () => validateExecutableDefinition({ ...definition, schemaNodes: [{ id: 'g', name: 'items', type: 'array', children: [] }] }),
    /invalid_schema/,
  )
  assert.throws(
    () =>
      validateExecutableDefinition({
        ...definition,
        schemaNodes: [first, { id: 'x', name: ' id ', type: 'number' }],
      }),
    /duplicate/,
  )
  for (const forbidden of ['constructor', 'prototype', '__proto__', '_description']) {
    assert.throws(
      () =>
        validateExecutableDefinition({
          ...definition,
          schemaNodes: [{ id: 'r', name: 'nest', type: 'object', children: [{ id: 'f', name: forbidden, type: 'string' }] }],
        }),
      /invalid_schema/,
    )
  }
})

const catalog = { ...definition, recordScope: 'records' as const }

function setupTemplate(t, options: { mode?: 'sample' | 'single' | 'batch'; schemaOverride?: unknown; withValue?: boolean } = {}) {
  const { lib, q, db, file } = fixture(t)
  const store = new DefinitionStore(q)
  const reviews = new Reviews(q)
  const project = lib.create('Keep')
  const rev = store.initializeSchemaRevision({
    projectId: project.id,
    name: 'Catalog Template',
    origin: 'suggestion',
    summary: 'Initial suggestion',
    definition: catalog,
  })

  const runExtraction = (
    opts: {
      schemaRevisionId?: string
      projectId?: string
      sourceRevisionId?: string
      mode?: 'sample' | 'single' | 'batch'
      final?: boolean
      schema?: unknown
      withValue?: boolean
    } = {},
  ) => {
    const selectionId = randomUUID()
    const targetRevId = opts.schemaRevisionId ?? rev.id
    const inputs = {
      projectId: opts.projectId ?? project.id,
      sourceRevisionId: opts.sourceRevisionId ?? randomUUID(),
      generation: 'g',
      selectionId,
      schemaRevisionId: targetRevId,
      strategy: 'CATALOG',
      model: 'test',
      mode: opts.mode ?? options.mode ?? 'single',
      schema: opts.schema !== undefined ? opts.schema : (options.schemaOverride ?? catalog),
    }
    q.admit(randomUUID(), inputs)
    const job = q.claim()!
    const values = (opts.withValue ?? options.withValue)
      ? [
          {
            id: 'val-1',
            recordId: 'rec-1',
            fieldId: 'one',
            path: ['records', 0, 'title'],
            modelValue: 'Atlante',
            selectionId,
            schemaRevisionId: targetRevId,
            processing: 'saved',
            grounding: 'ungrounded',
            node: { id: 'one', type: 'string', name: 'title' },
            evidence: [],
            lineage: [],
          },
        ]
      : []
    const final = opts.final ?? true
    q.publish(
      job,
      1,
      {
        answers: {},
        snapshot: {
          records: values.length ? [{ title: 'Atlante' }] : [],
          values,
          coverage: { processingComplete: final },
        },
      },
      final,
    )
    return job
  }

  return { lib, q, db, file, store, reviews, project, rev, runExtraction }
}

test('changing inputs on a finished run leaves a newer run on the same PDF untouched', t => {
  const { runExtraction, q } = setupTemplate(t)
  const older = runExtraction({ final: true })
  const newer = q.admit(randomUUID(), { ...older.inputs, selectionId: randomUUID() })
  const edit = q.stageSelection(older.id, q.get(older.id).controlVersion, {
    ...older.inputs, selectionId: randomUUID(),
  })
  q.adoptSelection(older.id, edit.controlVersion, edit.selectionId, [])
  assert.equal(q.get(older.id).state, 'paused')
  assert.deepEqual(q.get(newer.id), newer)
})

test('discarded inputs no longer pin a template, pending and adopted selections still do', t => {
  const { q, store, project, rev } = setupTemplate(t)
  const make = (name: string) => store.initializeSchemaRevision({ projectId: project.id, name, definition: catalog })
  const draft = make('Draft')
  const job = q.admit(randomUUID(), {
    projectId: project.id, sourceRevisionId: randomUUID(), schemaRevisionId: rev.id,
    selectionId: randomUUID(), strategy: 'CATALOG', generation: 'g', model: 'm', schema: rev.definition,
  })
  const stage = (other: typeof rev) => q.stageSelection(job.id, q.get(job.id).controlVersion, {
    ...job.inputs, selectionId: randomUUID(), schemaRevisionId: other.id, schema: other.definition,
  })
  const staged = stage(draft)
  assert.throws(() => store.deleteExtractionSchema(draft.extractionSchemaId), /extraction_schema_has_extractions/)
  q.durableCommand(job.id, { id: randomUUID(), action: 'discard', expectedVersion: staged.controlVersion })
  const count = () => store.listExtractionSchemas(project.id).find(item => item.id === draft.extractionSchemaId)?.extractionCount
  assert.equal(count(), 0)
  store.deleteExtractionSchema(draft.extractionSchemaId)
  assert.equal(q.selection(job.id, staged.selectionId), undefined)
  const adopted = make('Adopted')
  const next = stage(adopted)
  q.adoptSelection(job.id, next.controlVersion, next.selectionId, [])
  assert.throws(() => store.deleteExtractionSchema(adopted.extractionSchemaId), /extraction_schema_has_extractions/)
  assert.throws(() => store.deleteExtractionSchema(rev.extractionSchemaId), /extraction_schema_has_extractions/)
})

test('DefinitionStore CRUD: multi-template list, revisions, idempotent init, optimistic concurrency, rename, delete guard', (t) => {
  const { q, lib } = fixture(t)
  const store = new DefinitionStore(q)
  const p = lib.create('Research')

  const fixedSchemaId = randomUUID()
  const rev1 = store.initializeSchemaRevision({
    projectId: p.id,
    extractionSchemaId: fixedSchemaId,
    name: '  Initial Name  ',
    origin: 'suggestion',
    summary: 'Suggested from PDF',
    sourceCoverage: { complete: true },
    definition: { recordDescription: 'WIP', schemaNodes: [], recordScope: null },
  })
  assert.equal(rev1.extractionSchemaId, fixedSchemaId)
  assert.equal(rev1.revisionNumber, 1)
  assert.equal(rev1.origin, 'suggestion')
  assert.equal(rev1.summary, 'Suggested from PDF')
  assert.deepEqual(rev1.sourceCoverage, { complete: true })
  assert.equal(rev1.recordScope, null)
  assert.equal(rev1.approved, false)
  assert.equal(rev1.stabilisedAt, null)

  // Idempotent initialize for same extractionSchemaId returns existing latest.
  const idempotent = store.initializeSchemaRevision({
    projectId: p.id,
    extractionSchemaId: fixedSchemaId,
    origin: 'researcher-edit',
    definition: catalog,
  })
  assert.deepEqual(idempotent, rev1)

  // Append revision 2, inheriting sourceCoverage and setting recordScope.
  const rev2 = store.appendSchemaRevision({
    projectId: p.id,
    extractionSchemaId: fixedSchemaId,
    baseRevisionId: rev1.id,
    origin: 'researcher-edit',
    definition: catalog,
  })
  assert.equal(rev2.revisionNumber, 2)
  assert.equal(rev2.recordScope, 'records')
  assert.deepEqual(rev2.sourceCoverage, { complete: true })
  assert.match(rev2.summary, /added|many records/i)

  // Append revision 3 without recordScope key inherits head's recordScope and clears sourceCoverage when null.
  const rev3 = store.appendSchemaRevision({
    projectId: p.id,
    extractionSchemaId: fixedSchemaId,
    baseRevisionId: rev2.id,
    origin: 'model-edit',
    summary: 'Model added author',
    sourceCoverage: null,
    definition: {
      recordDescription: 'Article',
      schemaNodes: [
        { id: 'one', type: 'string', name: 'title' },
        { id: 'two', type: 'string', name: 'author' },
      ],
    },
  })
  assert.equal(rev3.revisionNumber, 3)
  assert.equal(rev3.recordScope, 'records')
  assert.equal(rev3.sourceCoverage, null)
  assert.equal(rev3.origin, 'model-edit')

  // Stale baseRevisionId throws revision_conflict.
  assert.throws(
    () =>
      store.appendSchemaRevision({
        projectId: p.id,
        extractionSchemaId: fixedSchemaId,
        baseRevisionId: rev1.id,
        definition: catalog,
      }),
    /revision_conflict/,
  )

  // List revisions descending & get single revision.
  const revisions = store.listSchemaRevisions(fixedSchemaId)
  assert.deepEqual(revisions.map((r) => r.revisionNumber), [3, 2, 1])
  assert.deepEqual(store.listSchemaRevisions(fixedSchemaId, 2).map((r) => r.revisionNumber), [3, 2])
  assert.deepEqual(store.listSchemaRevisions(fixedSchemaId, 2, 2).map((r) => r.revisionNumber), [1])
  assert.deepEqual(store.listSchemaRevisions(fixedSchemaId, 2, 1), [])
  assert.throws(() => store.listSchemaRevisions(fixedSchemaId, 2, 0), /invalid_request/)
  assert.deepEqual(store.getSchemaRevision(rev2.id), rev2)

  // Second template in the same project.
  const otherRev = store.initializeSchemaRevision({
    projectId: p.id,
    name: 'Secondary',
    definition: definition,
  })
  const summaries = store.listExtractionSchemas(p.id)
  assert.equal(summaries.length, 2)
  const firstSummary = summaries.find((s) => s.id === fixedSchemaId)!
  assert.equal(firstSummary.name, 'Initial Name')
  assert.equal(firstSummary.latestRevisionId, rev3.id)
  assert.equal(firstSummary.latestRevisionNumber, 3)
  assert.equal(firstSummary.latestFieldCount, 2)
  assert.equal(firstSummary.hasStabilisedRevision, false)
  assert.equal(firstSummary.extractionCount, 0)

  // Rename validation and update (512-char limit matching Studio defaultSchemaName).
  assert.throws(() => store.renameExtractionSchema(fixedSchemaId, '   '), /invalid_request/)
  assert.throws(() => store.renameExtractionSchema(fixedSchemaId, 'a'.repeat(513)), /invalid_request/)
  const name200 = 'n'.repeat(200)
  assert.equal(store.renameExtractionSchema(fixedSchemaId, name200).name, name200)
  const name512 = 'm'.repeat(512)
  assert.equal(store.renameExtractionSchema(fixedSchemaId, name512).name, name512)
  const longInit = store.initializeSchemaRevision({
    projectId: p.id,
    name: name200,
    definition,
  })
  assert.equal(store.listExtractionSchemas(p.id).find((s) => s.id === longInit.extractionSchemaId)?.name, name200)
  store.deleteExtractionSchema(longInit.extractionSchemaId)
  const renamed = store.renameExtractionSchema(fixedSchemaId, '  Primary Codebook  ')
  assert.equal(renamed.name, 'Primary Codebook')

  // Delete succeeds when template has zero extractions.
  store.deleteExtractionSchema(otherRev.extractionSchemaId)
  assert.equal(store.listExtractionSchemas(p.id).length, 1)

  // Admit a job referencing rev2 (an older revision of fixedSchemaId) -> delete must reject!
  q.admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: randomUUID(),
    schemaRevisionId: rev2.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    generation: 'g',
    model: 'm',
  })
  assert.equal(store.listExtractionSchemas(p.id)[0].extractionCount, 1)
  assert.throws(() => store.deleteExtractionSchema(fixedSchemaId), /extraction_schema_has_extractions/)
})

for (const mode of ['single', 'sample', 'batch'] as const) {
  test(`first approval requires finalized review (${mode} mode) and allows immediate sibling re-approval`, (t) => {
    const { store, reviews, project, rev, runExtraction } = setupTemplate(t, { mode, withValue: true })

    // No extractions yet -> rejected.
    assert.throws(() => store.stabiliseSchemaRevision(rev.id), /schema_not_ready_to_stabilise/)

    // Completed extraction WITHOUT finalized review -> still rejected!
    const job = runExtraction()
    assert.throws(() => store.stabiliseSchemaRevision(rev.id), /schema_not_ready_to_stabilise/)

    // Decide the value and finalize review -> first approval succeeds!
    reviews.decide(job.id, 1, 0, 'val-1', { action: 'APPROVED' })
    reviews.finalize(job.id, 1, 1)

    const stabilised = store.stabiliseSchemaRevision(rev.id)
    assert.equal(stabilised.approved, true)
    assert.ok(stabilised.stabilisedAt?.endsWith('Z'))

    // Idempotent repeat preserves original stabilisedAt.
    const repeated = store.stabiliseSchemaRevision(rev.id)
    assert.equal(repeated.stabilisedAt, stabilised.stabilisedAt)

    // Appending a sibling revision allows immediate re-approval without a new extraction or review!
    const rev2 = store.appendSchemaRevision({
      projectId: project.id,
      extractionSchemaId: rev.extractionSchemaId,
      baseRevisionId: rev.id,
      definition: { ...catalog, recordDescription: 'Updated Catalog' },
    })
    assert.equal(rev2.approved, false)
    const reapproved = store.stabiliseSchemaRevision(rev2.id)
    assert.equal(reapproved.approved, true)
    assert.ok(reapproved.stabilisedAt?.endsWith('Z'))

    // A different template in the same project still requires its own finalized review!
    const separate = store.initializeSchemaRevision({
      projectId: project.id,
      name: 'Second Template',
      definition: catalog,
    })
    assert.throws(() => store.stabiliseSchemaRevision(separate.id), /schema_not_ready_to_stabilise/)
  })
}

test('first approval rejects review invalidated by subsequent correction after finalization', async (t) => {
  const { store, lib, db, file, project, reviews, rev, runExtraction } = setupTemplate(t, { mode: 'single', withValue: true })
  const source = await lib.importPDF(project.id, file)
  const job = runExtraction({ sourceRevisionId: source.id })
  reviews.decide(job.id, 1, 0, 'val-1', { action: 'APPROVED' })
  reviews.finalize(job.id, 1, 1)
  assert.equal(directory(db).projects[0]!.summary.reviewedSourceDocumentCount, 1)
  // Subsequent edit invalidates the finalized review until re-finalized.
  reviews.decide(job.id, 1, 1, 'val-1', { action: 'PENDING' })
  assert.equal(directory(db).projects[0]!.summary.reviewedSourceDocumentCount, 0)
  assert.throws(() => store.stabiliseSchemaRevision(rev.id), /schema_not_ready_to_stabilise/)

  reviews.decide(job.id, 1, 2, 'val-1', { action: 'EDITED', value: 'Corrected' })
  reviews.finalize(job.id, 1, 3)
  assert.equal(store.stabiliseSchemaRevision(rev.id).approved, true)
})

test('a finalized empty result is not a pilot, while a stopped and reviewed result with saved values is', t => {
  const { db, store, reviews, rev, runExtraction, project } = setupTemplate(t)
  const summary = () => directory(db).projects.find(item => item.id === project.id)!.summary
  const empty = runExtraction()
  reviews.finalize(empty.id, 1, 0)
  assert.equal(summary().currentSchemaRevisionReviewed, false)
  assert.equal(directory(db, project.id).reviewedJobs.get(empty.id), null)
  assert.throws(() => store.stabiliseSchemaRevision(rev.id), /schema_not_ready_to_stabilise/)
  const kept = runExtraction({ withValue: true, final: false })
  db.prepare("UPDATE job SET state='stopped',intent='STOP' WHERE id=?").run(kept.id)
  reviews.decide(kept.id, 1, 0, 'val-1', { action: 'APPROVED' })
  reviews.finalize(kept.id, 1, 1)
  assert.equal(summary().currentSchemaRevisionReviewed, true)
  assert.equal(store.stabiliseSchemaRevision(rev.id).approved, true)
})

for (const state of ['paused', 'interrupted', 'failed', 'stopped'] as const) {
  test('a current reviewed pilot with saved values permits approval while ' + state, async t => {
    const { db, q, lib, file, store, reviews, rev, runExtraction, project } = setupTemplate(t)
    const source = await lib.importPDF(project.id, file)
    const job = runExtraction({ sourceRevisionId: source.id, withValue: true, final: false })
    if (state === 'stopped') q.command(job.id, 'STOP')
    if (state === 'paused') q.command(job.id, 'PAUSE')
    if (state === 'interrupted') q.recover()
    else q.finish(job)
    assert.equal(q.get(job.id).state, state)
    const durable = new DurableStore(q)
    const { feedbackVersion } = durable.saveCorrection(job.id, 'val-1', {
      expectedRevision: 0, snapshotVersion: 1, action: 'APPROVED', evidence: [], included: true,
    })
    durable.finalize(job.id, { snapshotVersion: 1, feedbackVersion })
    assert.equal(reviews.finalize(job.id, 1, feedbackVersion).finalized, true)
    assert.equal(directory(db, project.id).reviewedJobs.get(job.id), rev.id)
    assert.equal(store.stabiliseSchemaRevision(rev.id).approved, true)
    const summary = directory(db, project.id).projects.find(p => p.id === project.id)!.summary
    assert.equal(summary.pendingExtractionSourceDocumentCount, 0)
    assert.equal(summary.phase, 'review')
  })
}

test('first approval follows the published selection when another template is adopted without new output', t => {
  const { db, store, q, reviews, rev, runExtraction, project } = setupTemplate(t)
  const job = runExtraction({ withValue: true })
  reviews.decide(job.id, 1, 0, 'val-1', { action: 'APPROVED' })
  reviews.finalize(job.id, 1, 1)
  const other = store.initializeSchemaRevision({ projectId: project.id, definition: catalog })
  const edit = q.stageSelection(job.id, q.get(job.id).controlVersion, {
    ...job.inputs, selectionId: randomUUID(), schemaRevisionId: other.id,
  })
  q.adoptSelection(job.id, edit.controlVersion, edit.selectionId, [])
  assert.equal(directory(db, project.id).reviewedJobs.get(job.id), rev.id)
  assert.throws(() => store.stabiliseSchemaRevision(other.id), /schema_not_ready_to_stabilise/)
  assert.equal(store.stabiliseSchemaRevision(rev.id).approved, true)
})

for (const kind of [
  'wrong revision',
  'wrong project',
  'partial',
  'without head',
  'different selection',
  'bad source',
  'bad schema',
  'broken snapshot',
]) {
  test('stabiliseSchemaRevision rejects tampered/incomplete extraction: ' + kind, (t) => {
    const { lib, db, store, reviews, project, rev, runExtraction } = setupTemplate(t, { mode: 'single' })
    const otherRev = store.initializeSchemaRevision({ projectId: project.id, definition: catalog })
    const j = runExtraction({
      withValue: true,
      schemaRevisionId: kind === 'wrong revision' ? otherRev.id : rev.id,
      projectId: kind === 'wrong project' ? lib.create('Other').id : project.id,
      schema: kind === 'bad schema' ? { ...catalog, recordDescription: 'Changed' } : catalog,
      final: kind !== 'partial',
    })
    if (kind !== 'partial') {
      reviews.decide(j.id, 1, 0, 'val-1', { action: 'APPROVED' })
      reviews.finalize(j.id, 1, 1)
    }
    if (kind === 'without head') db.prepare('UPDATE job SET version=0 WHERE id=?').run(j.id)
    if (kind === 'different selection')
      db.prepare("UPDATE selection SET inputs=json_set(inputs,'$.selectionId','other') WHERE job=?").run(j.id)
    if (kind === 'bad source')
      db.prepare("UPDATE selection SET inputs=json_set(inputs,'$.sourceRevisionId','other') WHERE job=?").run(j.id)
    if (kind === 'broken snapshot')
      db.prepare(
        "UPDATE checkpoint SET header=json_set(header,'$.snapshot.coverage.processingComplete',json('false')) WHERE job=?",
      ).run(j.id)

    assert.throws(
      () => store.stabiliseSchemaRevision(rev.id),
      kind === 'broken snapshot' ? /Checkpoint digest mismatch|schema_not_ready_to_stabilise/ : /schema_not_ready_to_stabilise/,
    )
    assert.equal(store.getSchemaRevision(rev.id).approved, false)
  })
}

test('directory returns stable documentId across reprocess and reflects finalized review & sibling stabilisation', async (t) => {
  const { lib, db, file, store, reviews, project, rev, runExtraction } = setupTemplate(t, { mode: 'single', withValue: true })
  const source1 = await lib.importPDF(project.id, file)

  let dir = directory(db)
  assert.deepEqual(dir.projectSources, [
    {
      projectId: project.id,
      documentId: source1.documentId,
      id: source1.id,
      name: source1.name,
      createdAt: source1.createdAt,
      pageCount: 12,
    },
  ])
  assert.equal(dir.projects[0].summary.phase, 'pilot')
  assert.equal(dir.projects[0].summary.currentSchemaRevisionReviewed, false)

  // Completed unreviewed single extraction does NOT flip currentSchemaRevisionReviewed.
  const job = runExtraction({ sourceRevisionId: source1.id })
  dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionReviewed, false)
  assert.equal(dir.projects[0].summary.phase, 'pilot')

  // Finalizing review flips currentSchemaRevisionReviewed -> true and phase -> 'approve'.
  reviews.decide(job.id, 1, 0, 'val-1', { action: 'APPROVED' })
  reviews.finalize(job.id, 1, 1)
  dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionReviewed, true)
  assert.equal(dir.projects[0].summary.phase, 'approve')

  // Approving moves phase -> 'review'; appending a sibling revision moves directly to 'approve' (no re-pilot required).
  store.stabiliseSchemaRevision(rev.id)
  dir = directory(db)
  assert.equal(dir.projects[0].summary.schemaStabilised, true)
  assert.equal(dir.projects[0].summary.phase, 'review')

  store.appendSchemaRevision({
    projectId: project.id,
    extractionSchemaId: rev.extractionSchemaId,
    baseRevisionId: rev.id,
    definition: { ...catalog, recordDescription: 'Revised' },
  })
  dir = directory(db)
  assert.equal(dir.projects[0].summary.schemaStabilised, false)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionReviewed, true)
  assert.equal(dir.projects[0].summary.phase, 'approve')

  // Reprocessing updates source_revision.id while preserving stable documentId.
  const source2 = await lib.reprocess(source1.id, true)
  dir = directory(db)
  assert.equal(dir.projectSources[0].documentId, source1.documentId)
  assert.equal(dir.projectSources[0].id, source2.id)
  assert.notEqual(source2.id, source1.id)
})

test('directory remembers the explicitly selected template, then falls back to the newest created draft', async (t) => {
  const { lib, db, file, store, reviews, project, rev: revA, runExtraction } = setupTemplate(t, { mode: 'single', withValue: true })
  const source1 = await lib.importPDF(project.id, file)
  // Create second template B AFTER A so B has a higher revision ordinal, and leave B unapproved.
  const revB = store.initializeSchemaRevision({
    projectId: project.id,
    name: 'Unapproved Draft B',
    definition: { ...catalog, recordDescription: 'Draft B' },
  })

  // Open, pilot, finalize, and approve template A.
  const jobA = runExtraction({ schemaRevisionId: revA.id, sourceRevisionId: source1.id })
  reviews.decide(jobA.id, 1, 0, 'val-1', { action: 'APPROVED' })
  reviews.finalize(jobA.id, 1, 1)
  store.stabiliseSchemaRevision(revA.id)

  let dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionId, revB.id)
  assert.equal(dir.projects[0].summary.schemaStabilised, false)
  assert.equal(dir.projects[0].summary.phase, 'pilot')
  assert.equal(dir.projects[0].summary.lastActivityAt, store.getSchemaRevision(revA.id).stabilisedAt)
  assert.ok(dir.recentActivity.some(e => e.kind === 'review_decisions_stored' && e.projectContextId === project.id))
  assert.ok(dir.recentActivity.some(e => e.kind === 'schema_revision_appended' && e.projectContextName === project.name))
  assert.ok(dir.recentActivity.some(e => e.kind === 'extraction_appended'))
  assert.ok(dir.recentActivity.length <= 5 && dir.recentActivity.every((e, i) =>
    !i || e.occurredAt <= dir.recentActivity[i - 1]!.occurredAt))
  assert.throws(() => store.selectProjectTemplate(randomUUID(), revA.extractionSchemaId), /unknown_schema/)
  store.selectProjectTemplate(project.id, revA.extractionSchemaId)
  dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionId, revA.id)
  assert.equal(dir.projects[0].summary.phase, 'review')
  assert.equal(dir.projects[0].schemaSummaries?.length, 2)
  const summaryA = dir.projects[0].schemaSummaries!.find((s) => s.extractionSchemaId === revA.extractionSchemaId)!
  const summaryB = dir.projects[0].schemaSummaries!.find((s) => s.extractionSchemaId === revB.extractionSchemaId)!
  assert.equal(summaryA.approved, true)
  assert.equal(summaryA.latestRevisionId, revA.id)
  assert.equal(summaryA.pendingExtractionSourceDocumentCount, 0)
  assert.equal(summaryA.phase, 'review')
  assert.equal(summaryB.approved, false)
  assert.equal(summaryB.latestRevisionId, revB.id)
  assert.equal(summaryB.pendingExtractionSourceDocumentCount, 1)
  assert.equal(summaryB.phase, 'pilot')

  // Creating another draft preserves the explicit choice.
  const revC = store.initializeSchemaRevision({
    projectId: project.id,
    name: 'Unapproved Draft C',
    definition: { ...catalog, recordDescription: 'Draft C' },
  })
  dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionId, revA.id)
  assert.equal(dir.projects[0].summary.schemaStabilised, true)

  // Deleting an explicitly selected template restores the creation-order fallback.
  store.selectProjectTemplate(project.id, revC.extractionSchemaId)
  assert.equal(directory(db).projects[0].summary.currentSchemaRevisionId, revC.id)
  store.deleteExtractionSchema(revC.extractionSchemaId)
  assert.equal(directory(db).projects[0].summary.currentSchemaRevisionId, revB.id)
  // Now approve B.
  const jobB = runExtraction({ schemaRevisionId: revB.id, sourceRevisionId: source1.id, schema: revB.definition })
  reviews.decide(jobB.id, 1, 1, 'val-1', { action: 'APPROVED' })
  reviews.finalize(jobB.id, 1, 2)
  store.stabiliseSchemaRevision(revB.id)
  dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionId, revB.id)
  assert.equal(dir.projects[0].summary.schemaStabilised, true)

  // Re-approving an earlier template leaves the chosen template alone.
  const revA2 = store.appendSchemaRevision({
    projectId: project.id,
    extractionSchemaId: revA.extractionSchemaId,
    baseRevisionId: revA.id,
    definition: { ...catalog, recordDescription: 'Catalog A v2' },
  })
  store.stabiliseSchemaRevision(revA2.id)
  dir = directory(db)
  assert.equal(dir.projects[0].summary.currentSchemaRevisionId, revB.id)
  assert.equal(dir.projects[0].summary.schemaStabilised, true)
  store.selectProjectTemplate(project.id, revA.extractionSchemaId)
  assert.equal(directory(db).projects[0].summary.currentSchemaRevisionId, revA2.id)
})

test('stabiliseSchemaRevision validates executable schema on both first approval and sibling re-approval', (t) => {
  const { store, reviews, project, rev, runExtraction } = setupTemplate(t, { mode: 'single', withValue: true })
  const job = runExtraction()
  reviews.decide(job.id, 1, 0, 'val-1', { action: 'APPROVED' })
  reviews.finalize(job.id, 1, 1)
  store.stabiliseSchemaRevision(rev.id)

  // Appending non-executable sibling revisions (empty fields, null scope, empty group, duplicate sibling names)
  // MUST be rejected on sibling re-approval and remain unapproved!
  const emptyFields = store.appendSchemaRevision({
    projectId: project.id,
    extractionSchemaId: rev.extractionSchemaId,
    baseRevisionId: rev.id,
    definition: { recordScope: 'records', recordDescription: 'Empty', schemaNodes: [] },
  })
  assert.throws(() => store.stabiliseSchemaRevision(emptyFields.id), /invalid_schema/)
  assert.equal(store.getSchemaRevision(emptyFields.id).approved, false)

  const nullScope = store.appendSchemaRevision({
    projectId: project.id,
    extractionSchemaId: rev.extractionSchemaId,
    baseRevisionId: emptyFields.id,
    definition: { ...catalog, recordScope: null },
  })
  assert.throws(() => store.stabiliseSchemaRevision(nullScope.id), /missing_scope/)
  assert.equal(store.getSchemaRevision(nullScope.id).approved, false)

  const dupNames = store.appendSchemaRevision({
    projectId: project.id,
    extractionSchemaId: rev.extractionSchemaId,
    baseRevisionId: nullScope.id,
    definition: {
      recordScope: 'records',
      recordDescription: 'Dup',
      schemaNodes: [
        { id: 'f1', name: 'title', type: 'string' },
        { id: 'f2', name: 'title', type: 'integer' },
      ],
    },
  })
  assert.throws(() => store.stabiliseSchemaRevision(dupNames.id), /duplicate/)
  assert.equal(store.getSchemaRevision(dupNames.id).approved, false)

  // First approval on a non-executable draft also fails executable validation immediately.
  const blankDraft = store.initializeSchemaRevision({
    projectId: project.id,
    name: 'Blank Draft',
    definition: { recordScope: 'records', recordDescription: 'Blank', schemaNodes: [] },
  })
  assert.throws(() => store.stabiliseSchemaRevision(blankDraft.id), /invalid_schema/)
  assert.equal(store.getSchemaRevision(blankDraft.id).approved, false)
})

test('directory keeps independent 1-doc batches separate (both distinct batchIds and legacy null batchId)', async (t) => {
  const { q, db, lib, file, store, project, rev } = setupTemplate(t)
  const s1 = await lib.importPDF(project.id, file)
  const { writeFileSync } = await import('node:fs')
  const { dirname, join } = await import('node:path')
  const file2 = join(dirname(file), 'second.pdf')
  writeFileSync(file2, '%PDF-1.6\nsecond pdf\n%%EOF')
  const s2 = await lib.importPDF(project.id, file2)

  // Two legacy 1-doc mode='batch' jobs without batchId (batchId omitted) must stay separate (memberCount === 1).
  q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: s1.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: s1.generation,
    strategy: 'CATALOG',
    model: 'test',
    mode: 'batch',
  })
  q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: s2.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: s2.generation,
    strategy: 'CATALOG',
    model: 'test',
    mode: 'batch',
  })
  const dir = directory(db)
  assert.deepEqual(dir.projects[0].summary.runningBatch, { completedMemberCount: 0, memberCount: 1 })
  assert.ok(store.getSchemaRevision(rev.id))
})

test('directory selects active RUN batch and exposes batchId while ignoring newer PAUSING pilot', async (t) => {
  const { q, db, lib, file, project, rev } = setupTemplate(t)
  const s1 = await lib.importPDF(project.id, file)
  const { writeFileSync } = await import('node:fs')
  const { dirname, join } = await import('node:path')
  const file2 = join(dirname(file), 'second.pdf')
  writeFileSync(file2, '%PDF-1.6\nsecond pdf\n%%EOF')
  const s2 = await lib.importPDF(project.id, file2)

  // Older batch A (2 members: 1 complete, 1 running with intent RUN)
  const batchA = randomUUID()
  const a1 = q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: s1.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: s1.generation,
    strategy: 'CATALOG',
    model: 'test',
    mode: 'batch',
    batchId: batchA,
  })
  const a2 = q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: s2.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: s2.generation,
    strategy: 'CATALOG',
    model: 'test',
    mode: 'batch',
    batchId: batchA,
  })
  db.prepare("UPDATE job SET state='complete', intent='RUN' WHERE id=?").run(a1.id)
  db.prepare("UPDATE job SET state='running', intent='RUN' WHERE id=?").run(a2.id)

  // Newer pilot B (higher rowid, running state but PAUSE intent => PAUSING)
  const batchB = randomUUID()
  const b1 = q.admit(randomUUID(), {
    projectId: project.id,
    sourceRevisionId: s1.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: s1.generation,
    strategy: 'CATALOG',
    model: 'test',
    mode: 'sample',
    batchId: batchB,
  })
  db.prepare("UPDATE job SET state='running', intent='PAUSE' WHERE id=?").run(b1.id)

  // Progress MUST select active RUN batch A (never PAUSING pilot B) and expose batchA.
  let dir = directory(db)
  assert.deepEqual(dir.projects[0].summary.runningBatch, {
    completedMemberCount: 1,
    memberCount: 2,
    batchId: batchA,
  })

  // With no work advancing, keep Stop for the newest paused round.
  db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id IN (?, ?)").run(a2.id, b1.id)
  assert.deepEqual(directory(db).projects[0].summary.runningBatch, {
    completedMemberCount: 0, memberCount: 1, batchId: batchB, estimateBasis: 'paused', estimatedCompletionAt: null,
  })
  db.prepare("UPDATE job SET state='running', intent='STOP' WHERE id=?").run(b1.id)
  for (const [state, intent] of [['failed', 'RUN'], ['stopped', 'STOP']]) {
    db.prepare('UPDATE job SET state=?, intent=? WHERE id=?').run(state, intent, a1.id)
    assert.deepEqual(directory(db).projects[0].summary.runningBatch, {
      completedMemberCount: 1, memberCount: 2, batchId: batchA, estimateBasis: 'paused', estimatedCompletionAt: null,
    })
  }
  // If pilot B resumes with intent RUN (newer active job), directory picks pilot B.
  db.prepare("UPDATE job SET intent='RUN' WHERE id=?").run(b1.id)
  dir = directory(db)
  assert.deepEqual(dir.projects[0].summary.runningBatch, {
    completedMemberCount: 0,
    memberCount: 1,
    batchId: batchB,
  })
})

test('schema definition size cap rejects definitions over 4 MiB with schema_too_large across parseDraft, DefinitionStore, and Library.saveSchema', (t) => {
  assert.equal(MAX_SCHEMA_DEFINITION_BYTES, 4 * 1024 * 1024)
  const { q, lib } = fixture(t)
  const store = new DefinitionStore(q)
  const p = lib.create('Large Template Cap')

  const oversized = {
    recordScope: 'records' as const,
    recordDescription: 'Valid record',
    schemaNodes: [
      { id: 'big-field', name: 'notes', type: 'string' as const, description: 'X'.repeat(MAX_SCHEMA_DEFINITION_BYTES + 1024) },
    ],
  }
  assert.throws(() => parseDraft(oversized), (err: Error) => err.message === 'schema_too_large')
  assert.throws(() => validateExecutableDefinition(oversized), (err: Error) => err.message === 'schema_too_large')
  assert.throws(
    () => store.initializeSchemaRevision({ projectId: p.id, name: 'Huge', definition: oversized }),
    (err: Error) => err.message === 'schema_too_large',
  )
  assert.throws(
    () => lib.saveSchema(p.id, oversized),
    (err: Error) => err.message === 'schema_too_large',
  )

  const initial = store.initializeSchemaRevision({
    projectId: p.id,
    name: 'Normal',
    definition: {
      recordScope: 'records',
      recordDescription: 'Valid record',
      schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: 'A'.repeat(1024) }],
    },
  })
  assert.throws(
    () =>
      store.appendSchemaRevision({
        projectId: p.id,
        extractionSchemaId: initial.extractionSchemaId,
        baseRevisionId: initial.id,
        definition: oversized,
      }),
    (err: Error) => err.message === 'schema_too_large',
  )
  assert.equal(store.listSchemaRevisions(initial.extractionSchemaId).length, 1)
})

test('appending without a scope counts the exact inherited UTF-8 bytes at 4 MiB', (t) => {
  const { q, lib } = fixture(t)
  const store = new DefinitionStore(q)
  const projectId = lib.create('Template size').id
  for (const recordScope of [null, 'records', 'document'] as const) {
    const base = {
      recordDescription: 'One place record.',
      schemaNodes: [{ id: 'node-place', name: 'place', type: 'string' as const }],
    }
    const initial = store.initializeSchemaRevision({
      projectId, name: recordScope ?? 'Undeclared', definition: { ...base, recordScope },
    })
    const room = MAX_SCHEMA_DEFINITION_BYTES - Buffer.byteLength(JSON.stringify({ ...base, recordScope }))
    const append = (extra: string) => store.appendSchemaRevision({
      projectId,
      extractionSchemaId: initial.extractionSchemaId,
      baseRevisionId: initial.id,
      definition: {
        ...base,
        schemaNodes: [{ ...base.schemaNodes[0], name: 'placeé' + 'x'.repeat(room - 2) + extra }],
      },
    })
    assert.throws(() => append('x'), /schema_too_large/)
    assert.equal(append('').recordScope, recordScope)
  }
})

function reviewArticleText(reviews: Reviews, jobId: string) {
  const page = reviews.decide(jobId, 1, reviews.read(jobId, 1).revision, 'text', { action: 'APPROVED' })
  reviews.finalize(jobId, 1, page.revision)
}

test('directory scopes pendingExtractionSourceDocumentCount per template so another template run does not mark a completed PDF pending again (#8)', async (t) => {
  const { q, lib, db, file } = fixture(t)
  const store = new DefinitionStore(q)
  const reviews = new Reviews(q)
  const project = lib.create('Multi-Template Pending')
  const s1 = await lib.importPDF(project.id, file)
  const file2 = file + '.second.pdf'
  writeFileSync(file2, '%PDF-1.4\n% second doc for multi-template pending\n')
  t.after(() => rmSync(file2, { force: true }))
  const s2 = await lib.importPDF(project.id, file2)

  const revA = store.initializeSchemaRevision({
    projectId: project.id,
    name: 'Template A',
    definition: {
      recordScope: 'document',
      recordDescription: 'Record A',
      schemaNodes: [{ id: 'a-1', name: 'title', type: 'string' }],
    },
  })
  const revB = store.initializeSchemaRevision({
    projectId: project.id,
    name: 'Template B',
    definition: {
      recordScope: 'document',
      recordDescription: 'Record B',
      schemaNodes: [{ id: 'b-1', name: 'author', type: 'string' }],
    },
  })

  const runComplete = (source: typeof s1, rev: typeof revA) => {
    const selId = randomUUID()
    const job = q.admit(randomUUID(), {
      projectId: project.id,
      sourceRevisionId: source.id,
      documentId: source.documentId,
      schemaRevisionId: rev.id,
      selectionId: selId,
      generation: source.generation,
      strategy: 'ARTICLE',
      model: 'test',
      mode: 'single',
    })
    const claimed = q.claim()!
    const node = rev.definition.schemaNodes[0]!
    q.publish(claimed, 1, {
      snapshot: {
        values: [{ id: 'text', recordId: 'article', fieldId: node.id, path: [node.name], modelValue: 'Ok',
          selectionId: claimed.inputs.selectionId, schemaRevisionId: rev.id, processing: 'saved', grounding: 'ungrounded',
          node, evidence: [], lineage: [] }],
        records: [{ [node.name]: 'Ok' }],
        coverage: { processingComplete: true, sourceGeneration: source.generation },
      },
      answers: {},
    }, true)
    return job
  }

  // Complete & finalize Template A on PDF 1, then approve Template A.
  const jobA1 = runComplete(s1, revA)
  reviewArticleText(reviews, jobA1.id)
  store.stabiliseSchemaRevision(revA.id)

  // Now run Template B on PDF 1 (globally newer job on PDF 1!).
  runComplete(s1, revB)

  const dir1 = directory(db)
  const proj1 = dir1.projects[0]!
  const sumA1 = proj1.schemaSummaries!.find(s => s.extractionSchemaId === revA.extractionSchemaId)!
  const sumB1 = proj1.schemaSummaries!.find(s => s.extractionSchemaId === revB.extractionSchemaId)!
  assert.equal(sumA1.pendingExtractionSourceDocumentCount, 1, 'PDF 1 completed under Template A MUST NOT become pending again after Template B runs (#8)')
  assert.equal(sumB1.pendingExtractionSourceDocumentCount, 1)

  // Complete Template A on PDF 2 -> Template A now has 0 pending docs (phase: 'review')!
  runComplete(s2, revA)
  const dir2 = directory(db)
  const sumA2 = dir2.projects[0]!.schemaSummaries!.find(s => s.extractionSchemaId === revA.extractionSchemaId)!
  assert.equal(sumA2.pendingExtractionSourceDocumentCount, 0)
  assert.equal(sumA2.phase, 'review')
})

test('Round 18 (#9 & #10): directory scopes reviewed/extracted counts to the default template and exposes defaultExtractionSchemaId', async (t) => {
  const { db, q, lib, file } = fixture(t)
  const store = new DefinitionStore(q)
  const reviews = new Reviews(q)
  const project1 = lib.create('Approved Unreviewed + Reviewed Draft')
  const s1 = await lib.importPDF(project1.id, file)

  const revA = store.initializeSchemaRevision({
    projectId: project1.id,
    name: 'Approved Template A',
    definition: {
      recordScope: 'document',
      recordDescription: 'Record A',
      schemaNodes: [{ id: 'r18-a', name: 'title', type: 'string' }],
    },
  })
  const revB = store.initializeSchemaRevision({
    projectId: project1.id,
    name: 'Draft Template B',
    definition: {
      recordScope: 'document',
      recordDescription: 'Record B',
      schemaNodes: [{ id: 'r18-b', name: 'author', type: 'string' }],
    },
  })

  const runComplete = (projectId: string, source: typeof s1, rev: typeof revA) => {
    const job = q.admit(randomUUID(), {
      projectId,
      sourceRevisionId: source.id,
      documentId: source.documentId,
      schemaRevisionId: rev.id,
      selectionId: randomUUID(),
      generation: source.generation,
      strategy: 'ARTICLE',
      model: 'test',
      mode: 'single',
    })
    const claimed = q.claim()!
    const node = rev.definition.schemaNodes[0]!
    q.publish(claimed, 1, {
      snapshot: {
        values: [{ id: 'text', recordId: 'article', fieldId: node.id, path: [node.name], modelValue: 'Ok',
          selectionId: claimed.inputs.selectionId, schemaRevisionId: rev.id, processing: 'saved', grounding: 'ungrounded',
          node, evidence: [], lineage: [] }],
        records: [{ [node.name]: 'Ok' }],
        coverage: { processingComplete: true, sourceGeneration: source.generation },
      },
      answers: {},
    }, true)
    return job
  }

  // Approve Template A after an earlier revision, then edit/approve a new rev OR approve revA directly and run an unreviewed extraction on s1.
  // First finalize a trial on revA R1, approve R1, then append revA R2, run unreviewed on R2, and approve R2 — or simply approve revA directly on DB
  // and run a newer unreviewed extraction on s1 under revA, then a newer reviewed trial under draft revB!
  const jobA1 = runComplete(project1.id, s1, revA)
  reviewArticleText(reviews, jobA1.id)
  store.stabiliseSchemaRevision(revA.id)
  // Run a fresh unreviewed extraction under approved Template A (so Template A's latest extraction on s1 is unreviewed).
  runComplete(project1.id, s1, revA)
  // Now run and finalize a newer trial under draft Template B on the exact same PDF!
  const jobB1 = runComplete(project1.id, s1, revB)
  reviewArticleText(reviews, jobB1.id)

  assert.equal(directory(db).projects.find(p => p.id === project1.id)!.summary.defaultExtractionSchemaId, revB.extractionSchemaId)
  store.selectProjectTemplate(project1.id, revA.extractionSchemaId)
  const dir1 = directory(db)
  const p1 = dir1.projects.find(p => p.id === project1.id)!
  assert.equal(p1.summary.defaultExtractionSchemaId, revA.extractionSchemaId)
  assert.equal(p1.summary.currentSchemaRevisionId, revA.id)
  assert.equal(p1.summary.phase, 'review')
  assert.equal(p1.summary.pendingExtractionSourceDocumentCount, 0)
  assert.equal(p1.summary.extractedSourceDocumentCount, 1)
  assert.equal(
    p1.summary.reviewedSourceDocumentCount,
    0,
    'reviewed draft trial under Template B MUST NOT mark unreviewed approved Template A as Validated on Home (#9)',
  )
  const p1SumB = p1.schemaSummaries!.find(s => s.extractionSchemaId === revB.extractionSchemaId)!
  assert.equal(p1SumB.extractedSourceDocumentCount, 1)
  assert.equal(p1SumB.reviewedSourceDocumentCount, 1)

  // A newer untouched draft remains the default after a different draft is reviewed.
  const project2 = lib.create('Reviewed Draft + Newer Untouched Draft')
  const s2 = await lib.importPDF(project2.id, file)
  const draftA = store.initializeSchemaRevision({
    projectId: project2.id,
    name: 'Reviewed Draft A',
    definition: {
      recordScope: 'document',
      recordDescription: 'Draft A',
      schemaNodes: [{ id: 'r18-da', name: 'title', type: 'string' }],
    },
  })
  const jobDA = runComplete(project2.id, s2, draftA)
  reviewArticleText(reviews, jobDA.id)
  const draftB = store.initializeSchemaRevision({
    projectId: project2.id,
    name: 'Newer Untouched Draft B',
    definition: {
      recordScope: 'document',
      recordDescription: 'Draft B',
      schemaNodes: [{ id: 'r18-db', name: 'notes', type: 'string' }],
    },
  })

  const dir2 = directory(db)
  const p2 = dir2.projects.find(p => p.id === project2.id)!
  assert.equal(p2.summary.defaultExtractionSchemaId, draftB.extractionSchemaId)
  assert.equal(p2.summary.currentSchemaRevisionId, draftB.id)
  assert.equal(p2.summary.phase, 'pilot')
  assert.equal(p2.summary.extractedSourceDocumentCount, 0)
  assert.equal(p2.summary.reviewedSourceDocumentCount, 0)
  const p2SumB = p2.schemaSummaries!.find(s => s.extractionSchemaId === draftB.extractionSchemaId)!
  assert.equal(p2SumB.phase, 'pilot')
  assert.equal(p2SumB.extractedSourceDocumentCount, 0)
  assert.equal(p2SumB.reviewedSourceDocumentCount, 0)

  // Editing an older template does not make it the newest creation.
  const project3 = lib.create('Edited Draft Tie-Break')
  await lib.importPDF(project3.id, file)
  const tieA = store.initializeSchemaRevision({
    projectId: project3.id,
    name: 'Draft A',
    definition: { recordScope: 'document', recordDescription: 'A v1', schemaNodes: [{ id: 't-a1', name: 'a', type: 'string' }] },
  })
  const tieB = store.initializeSchemaRevision({
    projectId: project3.id,
    name: 'Draft B',
    definition: { recordScope: 'document', recordDescription: 'B v1', schemaNodes: [{ id: 't-b1', name: 'b', type: 'string' }] },
  })
  const tieA2 = store.appendSchemaRevision({
    projectId: project3.id,
    extractionSchemaId: tieA.extractionSchemaId,
    expectedRevisionNumber: 1,
    definition: { recordScope: 'document', recordDescription: 'A v2', schemaNodes: [{ id: 't-a1', name: 'a', type: 'string' }] },
  })
  const listed = store.listExtractionSchemas(project3.id)
  const listedA = listed.find(s => s.id === tieA.extractionSchemaId)!
  const listedB = listed.find(s => s.id === tieB.extractionSchemaId)!
  assert.equal(typeof listedA.latestRevisionOrdinal, 'number')
  assert.equal(typeof listedB.latestRevisionOrdinal, 'number')
  assert.ok(listedA.latestRevisionOrdinal! > listedB.latestRevisionOrdinal!, 'edited Draft A MUST have higher latestRevisionOrdinal than untouched Draft B (#10)')
  assert.equal(listedA.latestRevisionCreatedAt, tieA2.createdAt)
  assert.equal(listedB.latestRevisionCreatedAt, tieB.createdAt)
  const dir3 = directory(db)
  const p3 = dir3.projects.find(p => p.id === project3.id)!
  assert.equal(p3.summary.defaultExtractionSchemaId, tieB.extractionSchemaId)
  assert.equal(p3.summary.currentSchemaRevisionId, tieB.id)
})
