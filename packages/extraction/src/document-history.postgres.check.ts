import { REFERENCE_ARTICLE } from './extraction-method.js'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client, Pool } from 'pg'
import type { TestContext } from 'node:test'
import { migrate, migrateBefore, provisionDatabase, seedResearchPins, ARTICLE_TREE } from '../../db/src/postgres-fixture.js'

/** A migrated disposable database with the record-scope history, and Extractions of its first document on demand. */
async function fixture(t: TestContext, name: string, before?: string) {
  const base = process.env.EXTRACTION_TEST_DATABASE_URL
  if (!base) throw new Error('Set EXTRACTION_TEST_DATABASE_URL to a guarded disposable target.')
  const target = await provisionDatabase(base, `free_test_${name}_${randomBytes(5).toString('hex')}`)
  const admin = new Client({ connectionString: target.url }), source = new Pool({ connectionString: target.url, max: 2 })
  t.after(async () => { await source.end(); await admin.end(); await target.drop() })
  if (before) await migrateBefore(target.url, before)
  else await migrate(target.url)
  await admin.connect()
  const repository = await import('./durable-repository.js')
  const history = await seedResearchPins(admin)
  const d1 = history.documents.d1
  const { preprocessId } = (await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1', [d1.sourceRepresentationRevisionId])).rows[0]
  const extraction = async (createdAt: string, batchExtractionId?: string) => {
    const id = randomUUID()
    await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings","createdAt","batchExtractionId")
      VALUES ($1,$2,$3,$4,'ARTICLE',$5,$6,$7)`, [id, d1.sourceDocumentId, d1.sourceRepresentationRevisionId, history.revisions.article, { article: REFERENCE_ARTICLE }, createdAt, batchExtractionId ?? null])
    await admin.query('BEGIN')
    await repository.initializeDurableExtraction(admin as never, id, { projectContextId: history.projectContextId, sourceRepresentationRevisionId: d1.sourceRepresentationRevisionId,
      schemaRevisionId: history.revisions.article, schemaTree: ARTICLE_TREE, strategy: 'ARTICLE', preprocessId,
      requestedModels: null, requestedSettings: { article: REFERENCE_ARTICLE } })
    await admin.query('COMMIT')
    return { id, selectionId: (await admin.query('SELECT "selectionId" FROM extraction_runtime.head WHERE id=$1', [id])).rows[0].selectionId as string }
  }
  const snapshot = (extractionId: string, version: number, selectionId: string, values: unknown[] = []) => admin.query(`INSERT INTO extraction_runtime.snapshot
    (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,$3,$4,$5,$6,'{}')`, [randomUUID(), extractionId, version, selectionId, randomBytes(32).toString('hex'), JSON.stringify(values)])
  /** A newer Source Representation of the document, a copy of its first. */
  const reprocess = async () => {
    const id = randomUUID()
    await admin.query(`INSERT INTO public."sourceRepresentationRevision" SELECT (jsonb_populate_record(r, jsonb_build_object('id',$2::uuid,
      'revisionNumber',r."revisionNumber"+1,'preprocessId',r."preprocessId"||':next'))).* FROM public."sourceRepresentationRevision" r WHERE r.id=$1`,
    [d1.sourceRepresentationRevisionId, id])
    return id
  }
  return { admin, source, history, d1, repository, extraction, snapshot, reprocess, upgrade: () => migrate(target.url) }
}

test('upgrading a live project preserves old cuts and trial status, then follows admission across the clock change', async t => {
  const { admin, source, history, d1, extraction, snapshot, upgrade, repository } =
    await fixture(t, 'order_upgrade', '20261231T1605_admission_order')
  const { projectContextId, revisions, accountId } = history
  const addBatch = async (time: string) => {
    const id = randomUUID()
    await admin.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings","createdAt")
      VALUES ($1,$2,$3,'ARTICLE',$4,$5)`, [id, projectContextId, revisions.article, { article: REFERENCE_ARTICLE }, time])
    const run = await extraction(time, id)
    await snapshot(run.id, 1, run.selectionId)
    await admin.query(`UPDATE extraction_runtime.head SET "snapshotVersion"=1,acknowledgement='COMPLETED' WHERE id=$1`, [run.id])
    await admin.query(`INSERT INTO extraction_runtime.finalization
      (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest","createdAt") VALUES ($1,$2,1,0,$3,$4)`,
    [randomUUID(), run.id, 'c'.repeat(64), time])
    return { id, extractionId: run.id }
  }
  // Old applications displayed the later time first, even if it was inserted first.
  const second = await addBatch('2026-03-01T12:00:00Z')
  const first = await addBatch('2026-03-01T11:00:00Z')
  // A different project's previously approved template has two batches
  // on either side of the legacy JS reader's millisecond precision boundary.
  const approved = await seedResearchPins(admin)
  await admin.query('UPDATE public."schemaRevision" SET "stabilisedAt"=$1 WHERE id=$2',
    ['2026-03-01T10:00:00.001900Z', approved.revisions.article])
  for (const time of ['2026-03-01T10:00:00.000999Z', '2026-03-01T10:00:00.001100Z']) {
    await admin.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings","createdAt")
      VALUES ($1,$2,$3,'ARTICLE',$4,$5)`, [randomUUID(), approved.projectContextId, approved.revisions.article, { article: REFERENCE_ARTICLE }, time])
  }
  const oldData = async () => (await admin.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(s)-'creationOrder' ORDER BY id) FROM public."extractionSchema" s) schemas,
    (SELECT jsonb_agg(to_jsonb(b)-'admissionOrder'-'trial' ORDER BY id) FROM public."batchExtraction" b) batches,
    (SELECT jsonb_agg(to_jsonb(e)-'admissionOrder' ORDER BY id) FROM public.extraction e) runs,
    (SELECT jsonb_agg(to_jsonb(f)-'finalizationOrder' ORDER BY id) FROM extraction_runtime.finalization f) cuts`)).rows
  const previous = await oldData()
  await upgrade()
  assert.deepEqual((await upgrade()).applied, [])
  assert.deepEqual(await oldData(), previous)
  const legacy = await admin.query('SELECT trial FROM public."batchExtraction" WHERE "projectContextId"=$1 AND "admissionOrder"=0 ORDER BY "createdAt"',
    [approved.projectContextId])
  assert.deepEqual(legacy.rows, [{ trial: true }, { trial: false }])
  const { createDisposableRuntime } = await import('db/postgres-test-helpers')
  const { createResearcherExtractionPersistence } = await import('./postgres-persistence.js')
  const { createResearcherProjectStore } = await import('db')
  const database = createDisposableRuntime(source)
  t.after(() => database.close())
  const persistence = createResearcherExtractionPersistence(accountId, {
    enqueue: async () => { throw new Error('Unexpected dispatch') }, statuses: async () => new Map(),
  }, { database })
  const store = createResearcherProjectStore(accountId, database)
  const owner = repository.createDurableRepository(accountId, source)
  const verify = async (expected: typeof first[]) => {
    const batches = await persistence.listBatches(projectContextId, 10)
    assert.deepEqual(batches?.map(batch => batch.batchExtractionId), expected.map(b => b.id))
    const page = await owner.documentHistory(projectContextId, d1.sourceDocumentId)
    assert.deepEqual(page.extractions.map(run => run.extractionId), expected.map(b => b.extractionId))
    const document = await persistence.readDocumentExtractions({ sourceDocumentId: d1.sourceDocumentId })
    assert.equal(document?.latestAttempt?.extractionId, expected[0]!.extractionId)
    assert.equal(document?.latestReviewed?.extractionId, expected[0]!.extractionId)
    const results = await store.listLatestExtractions(projectContextId)
    assert.deepEqual(results?.reviewedExtractions.map(item => item.extractionId), [expected[0]!.extractionId])
    assert.doesNotMatch(JSON.stringify({ batches, page, document, results }), /admissionOrder|finalizationOrder/)
    assert.equal(batches?.find(b => b.batchExtractionId === second.id)?.trial, true)
  }
  await verify([second, first])
  await admin.query('UPDATE public."schemaRevision" SET "stabilisedAt"=$1 WHERE id=$2', ['2026-03-01T10:00:00Z', revisions.article])
  const latest = await addBatch('2026-03-01T09:00:00Z')
  await verify([latest, second, first])
  assert.deepEqual((await persistence.listBatches(projectContextId, 1, latest.id))?.map(b => b.batchExtractionId), [second.id])
  assert.deepEqual((await persistence.listBatches(projectContextId, 1, second.id))?.map(b => b.batchExtractionId), [first.id])
})

test('overlapping batches on the same PDF do not change the result count or redirect Stop to a paused batch', async t => {
  const { admin, source, history, extraction } = await fixture(t, 'overlap_stop')
  const { projectContextId, revisions, accountId } = history
  const { createDisposableRuntime } = await import('db/postgres-test-helpers')
  const { createResearcherProjectStore } = await import('db')
  const database = createDisposableRuntime(source)
  t.after(() => database.close())
  const store = createResearcherProjectStore(accountId, database)
  const admit = async (time: string) => {
    const id = randomUUID()
    await admin.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings","createdAt")
      VALUES ($1,$2,$3,'ARTICLE',$4,$5)`, [id, projectContextId, revisions.article, { article: REFERENCE_ARTICLE }, time])
    return { id, member: (await extraction(time, id)).id }
  }
  const summary = async () => (await store.listProjectContexts(20)).find(row => row.projectContextId === projectContextId)!
    .templateSummaries!.find(item => item.summary.currentSchemaRevisionId === revisions.article)!.summary
  const first = await admit('2026-03-01T11:00:00Z')
  const before = await summary()
  assert.equal(before.runningBatch?.batchExtractionId, first.id)
  const second = await admit('2026-03-01T09:00:00Z')
  const after = await summary()
  assert.equal(after.extractionCount, before.extractionCount)
  assert.equal(after.runningBatch?.batchExtractionId, second.id)
  const pause = async (id: string) => admin.query("UPDATE extraction_runtime.head SET intent='PAUSE', acknowledgement='PAUSED' WHERE id=$1", [id])
  await pause(second.member)
  assert.equal((await summary()).runningBatch?.batchExtractionId, first.id)
  await pause(first.member)
  assert.deepEqual((await summary()).runningBatch, {
    batchExtractionId: second.id, completedMemberCount: 0, memberCount: 1, paused: true,
  })
})

test('History follows admission across timestamp ties, backwards clock changes, empty value windows and document boundaries', async t => {
  const { source, history, d1, repository: { createDurableRepository, DOCUMENT_HISTORY_LIMIT }, extraction } =
    await fixture(t, 'history_pages')
  const owner = createDurableRepository(history.accountId, source)
  const ids = []
  for (let i = 0; i <= DOCUMENT_HISTORY_LIMIT; i++) {
    ids.push((await extraction(i === 0 ? '2026-10-01T11:00:00.001Z' : '2026-10-01T10:00:00.001Z')).id)
  }
  ids.reverse()
  const scope = [history.projectContextId, d1.sourceDocumentId] as const
  const first = await owner.documentHistory(...scope)
  assert.equal(first.truncated, true)
  assert.deepEqual(first.extractions.map(row => row.extractionId), ids.slice(0, -1))
  const cursor = first.extractions.at(-1)!.extractionId
  const missing = await owner.valueHistory(...scope, ids[0]!, 'title')
  assert.equal(missing.nextBefore, cursor)
  assert.equal(missing.readings.length, 0)
  await extraction('2026-10-01T09:00:00.001Z')
  const older = await owner.documentHistory(...scope, cursor)
  assert.equal(older.truncated, false)
  assert.deepEqual(older.extractions.map(row => row.extractionId), ids.slice(-1))
  const value = await owner.valueHistory(...scope, ids[0]!, 'title', cursor)
  assert.equal(value.unmatched, 1)
  assert.equal(value.truncated, false)
  assert.deepEqual((await owner.documentHistory(...scope, randomUUID())).extractions, [])
  const other = await owner.documentHistory(history.projectContextId, history.documents.d2.sourceDocumentId, cursor)
  assert.deepEqual(other.extractions, [])
})

/** The document History list: live Extractions only, newest first, to their owner only, with the schema revisions their
 *  results and inputs used, their finalized reviews and whether they read the current Source Representation. */
test('document history lists an owned document\'s live Extractions with their revisions and reviews', async t => {
  const { admin, source, history, d1, repository: { createDurableRepository }, extraction, snapshot, reprocess } = await fixture(t, 'document_history')
  /** Another input selection of `extractionId`, a copy of `from` on the Catalog revision. */
  const selection = async (extractionId: string, from: string) => {
    const id = randomUUID()
    await admin.query(`INSERT INTO extraction_runtime.selection (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
      SELECT $1,"extractionId",ordinal+1,$3,"schemaHash","schemaTree",method,resolved,$4 FROM extraction_runtime.selection WHERE id=$2`,
    [id, from, history.revisions.catalog, randomBytes(32).toString('hex')])
    assert.equal((await admin.query('SELECT "extractionId" FROM extraction_runtime.selection WHERE id=$1', [id])).rows[0].extractionId, extractionId)
    return id
  }

  const deleted = await extraction('2026-10-01T10:00:00.000Z')
  const reviewed = await extraction('2026-10-02T10:00:00.000Z')
  const newest = await extraction('2026-10-03T10:00:00.000Z')
  await admin.query('UPDATE extraction_runtime.head SET deleted=true WHERE id=$1', [deleted.id])
  // Both snapshots were finalized. The clock moved backwards between them.
  const revised = await selection(reviewed.id, reviewed.selectionId)
  await snapshot(reviewed.id, 1, reviewed.selectionId)
  await snapshot(reviewed.id, 2, revised)
  await admin.query('UPDATE extraction_runtime.head SET "selectionId"=$2,"snapshotVersion"=2,acknowledgement=\'COMPLETED\' WHERE id=$1', [reviewed.id, revised])
  await admin.query(`INSERT INTO extraction_runtime.finalization (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest",
    "createdAt") VALUES ($1,$2,1,0,$3,'2026-10-02T13:00:00.000Z')`, [randomUUID(), reviewed.id, 'd'.repeat(64)])
  await admin.query(`INSERT INTO extraction_runtime.finalization (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest",
    "createdAt") VALUES ($1,$2,2,0,$3,'2026-10-02T12:00:00.000Z')`, [randomUUID(), reviewed.id, 'c'.repeat(64)])
  // Newest: nothing saved yet, revised inputs pending.
  await admin.query('UPDATE extraction_runtime.head SET "pendingSelectionId"=$2 WHERE id=$1', [newest.id, await selection(newest.id, newest.selectionId)])

  const revisionNumber = async (id: string) => (await admin.query('SELECT "revisionNumber" FROM public."schemaRevision" WHERE id=$1', [id])).rows[0].revisionNumber as number
  const article = { schemaRevisionId: history.revisions.article, templateName: 'Article', revisionNumber: await revisionNumber(history.revisions.article) }
  const catalog = { schemaRevisionId: history.revisions.catalog, templateName: 'Catalog', revisionNumber: await revisionNumber(history.revisions.catalog) }
  const owner = createDurableRepository(history.accountId, source)
  const listed = await owner.documentHistory(history.projectContextId, d1.sourceDocumentId)
  assert.equal(listed.truncated, false)
  assert.deepEqual(listed.extractions.map(each => each.extractionId), [newest.id, reviewed.id])
  const [first, second] = listed.extractions
  assert.deepEqual({ ...first, extractionId: undefined }, { extractionId: undefined, createdAt: '2026-10-03T10:00:00.000Z', status: 'QUEUED',
    strategy: 'ARTICLE', batchExtractionId: null, sourceRevisionNumber: 1, currentSource: true, schemaRevisions: [article],
    pendingSchemaRevision: catalog, finalizations: [] })
  assert.equal(second!.status, 'COMPLETED')
  assert.deepEqual(second!.schemaRevisions, [article, catalog].sort((left, right) => left.revisionNumber - right.revisionNumber || left.schemaRevisionId.localeCompare(right.schemaRevisionId)))
  assert.equal(second!.pendingSchemaRevision, null)
  assert.deepEqual(second!.finalizations, [
    { snapshotVersion: 2, feedbackVersion: 0, createdAt: '2026-10-02T12:00:00.000Z' },
    { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-10-02T13:00:00.000Z' },
  ])

  // A newer Source Representation leaves both on an earlier one.
  await reprocess()
  assert.deepEqual((await owner.documentHistory(history.projectContextId, d1.sourceDocumentId)).extractions.map(each => each.currentSource), [false, false])

  // Concealed: another researcher, another Project, or a document outside the Project.
  const stranger = randomUUID()
  await admin.query('INSERT INTO public."researcherAccount" (id,"tenantId","objectId","displayName","updatedAt") VALUES ($1,$2,$3,\'Stranger\',now())',
    [stranger, randomUUID(), randomUUID()])
  for (const [account, project, document] of [[stranger, history.projectContextId, d1.sourceDocumentId],
    [history.accountId, randomUUID(), d1.sourceDocumentId], [history.accountId, history.projectContextId, randomUUID()]] as const)
    await assert.rejects(() => createDurableRepository(account, source).documentHistory(project, document), /That Source Document was not found in this Project/)
})

/** One value's history: its latest reading in each Extraction of the document History window that read the same Source
 *  Representation, by identity only, with its historical name and the decision review shows; the rest counted. */
test('value history follows one value by identity across the document\'s Extractions', async t => {
  const { admin, source, history, d1, repository: { createDurableRepository }, extraction, snapshot, reprocess } = await fixture(t, 'value_history')
  const title = ARTICLE_TREE.schemaNodes[0]!
  const value = (selectionId: string, modelValue: string, node: object = title, id = 'v-title') => ({ id, recordId: 'record', fieldId: title.id,
    path: ['records', 0, title.name], selectionId, schemaRevisionId: history.revisions.article, node, modelValue, evidence: [], grounding: 'ungrounded',
    processing: 'saved', lineage: [] })
  const read = async (each: { id: string; selectionId: string }, values: unknown[]) => {
    await snapshot(each.id, 1, each.selectionId, values)
    await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=1 WHERE id=$1', [each.id])
  }
  const older = await extraction('2026-10-01T10:00:00.000Z')
  const deleted = await extraction('2026-10-02T10:00:00.000Z')
  const renamed = await extraction('2026-10-03T10:00:00.000Z')
  const without = await extraction('2026-10-04T10:00:00.000Z')
  await extraction('2026-10-05T10:00:00.000Z') // nothing saved yet
  const elsewhere = await extraction('2026-10-06T10:00:00.000Z')
  await read(older, [value(older.selectionId, 'Old title'), value(older.selectionId, 'Other', title, 'v-other')])
  await read(deleted, [value(deleted.selectionId, 'Deleted title')])
  await admin.query('UPDATE extraction_runtime.head SET deleted=true WHERE id=$1', [deleted.id])
  await read(renamed, [value(renamed.selectionId, 'New title', { ...title, name: 'heading' })])
  // Readings differ at the whole value: the model gives none, the researcher chooses one.
  const disputed = { ...value(without.selectionId, null as never, title, 'v-disputed'), disagreement: [{ path: [], alternatives: [
    { value: 'Harbour', segments: ['p1_s0'] }, { value: 'Quay', segments: ['p2_s0'] }] }] }
  const table = { ...value(without.selectionId, [{ count: 1 }] as never, { id: 'table', name: 'table', type: 'array', children: [{ id: 'count', name: 'count', type: 'integer' }] }, 'v-table'),
    fieldId: 'table', path: ['records', 0, 'table'] }
  await read(without, [value(without.selectionId, 'Other', title, 'v-other'), disputed, table])
  // The same bare identity on another Source Representation is not the same value.
  await read(elsewhere, [value(elsewhere.selectionId, 'Elsewhere title')])
  await admin.query('UPDATE public.extraction SET "sourceRepresentationRevisionId"=$2 WHERE id=$1', [elsewhere.id, await reprocess()])
  const owner = createDurableRepository(history.accountId, source)
  await owner.saveCorrection(renamed.id, 'v-title', { expectedRevision: 0, snapshotVersion: 1, action: 'EDITED', value: 'Fixed title' }, async () => ({}))

  const traced = await owner.valueHistory(history.projectContextId, d1.sourceDocumentId, older.id, 'v-title')
  assert.deepEqual({ ...traced, readings: undefined }, { truncated: false, untraceableRevisions: 1, unmatched: 2, readings: undefined })
  assert.deepEqual(traced.readings.map(each => each.extractionId), [renamed.id, older.id])
  const [latest, earlier] = traced.readings
  const revisionNumber = (await admin.query('SELECT "revisionNumber" FROM public."schemaRevision" WHERE id=$1', [history.revisions.article])).rows[0].revisionNumber
  assert.deepEqual({ ...latest, createdAt: undefined, status: undefined }, { extractionId: renamed.id, createdAt: undefined, status: undefined, snapshotVersion: 1,
    schemaRevision: { schemaRevisionId: history.revisions.article, revisionNumber, templateName: 'Article' }, node: { ...title, name: 'heading' }, processing: 'saved',
    modelValue: 'New title', disagreement: null, decision: { action: 'EDITED', value: 'Fixed title' }, decisionIncompatible: false })
  assert.equal(earlier!.node.name, 'title')
  assert.equal(earlier!.modelValue, 'Old title')
  assert.equal(earlier!.decision, null)
  // Review shows the same decision on the same value.
  const reviewed = (await owner.page(renamed.id, { valueId: 'v-title' })).values[0]!
  assert.deepEqual(latest!.decision, { action: reviewed.correction!.decision.action, value: reviewed.correction!.decision.value })
  // A chosen reading is the value review shows.
  await owner.saveCorrection(without.id, 'v-disputed', { expectedRevision: 0, snapshotVersion: 1, action: 'APPROVED', choices: [{ path: [], value: 'Quay' }] }, async () => ({}))
  const chosen = await owner.valueHistory(history.projectContextId, d1.sourceDocumentId, without.id, 'v-disputed')
  assert.deepEqual([chosen.readings.map(each => each.extractionId), chosen.unmatched], [[without.id], 3])
  assert.deepEqual([chosen.readings[0]!.decision, chosen.readings[0]!.disagreement], [{ action: 'APPROVED', value: 'Quay' }, disputed.disagreement])
  // A table its one cell completes, by an edit: review counts it approved with the edit; history shows whole-value
  // decisions only, so it never calls the extracted reading approved.
  await owner.saveCellApproval(without.id, 'v-table', { expectedRevision: 0, snapshotVersion: 1, path: ['records', 0, 'table', 0, 'count'], value: 2 })
  const completed = (await owner.page(without.id, { valueId: 'v-table' })).values[0]!
  assert.deepEqual([completed.correction!.decision.action, completed.editedCells], ['APPROVED', [{ path: ['records', 0, 'table', 0, 'count'], value: 2 }]])
  const cellEdited = await owner.valueHistory(history.projectContextId, d1.sourceDocumentId, without.id, 'v-table')
  assert.deepEqual([cellEdited.readings[0]!.modelValue, cellEdited.readings[0]!.decision], [[{ count: 1 }], null])
  // An anchor on the other Source Representation sees only its own.
  const there = await owner.valueHistory(history.projectContextId, d1.sourceDocumentId, elsewhere.id, 'v-title')
  assert.deepEqual([there.readings.map(each => each.modelValue), there.untraceableRevisions, there.unmatched], [['Elsewhere title'], 1, 0])

  // Concealed: another researcher, a deleted anchor, or an anchor outside the document.
  const stranger = randomUUID()
  await admin.query('INSERT INTO public."researcherAccount" (id,"tenantId","objectId","displayName","updatedAt") VALUES ($1,$2,$3,\'Stranger\',now())',
    [stranger, randomUUID(), randomUUID()])
  await assert.rejects(() => createDurableRepository(stranger, source).valueHistory(history.projectContextId, d1.sourceDocumentId, older.id, 'v-title'),
    /That Source Document was not found in this Project/)
  for (const anchor of [deleted.id, randomUUID()])
    await assert.rejects(() => owner.valueHistory(history.projectContextId, d1.sourceDocumentId, anchor, 'v-title'), /That Extraction was not found for this Source Document/)
  await assert.rejects(() => owner.valueHistory(history.projectContextId, history.documents.d2.sourceDocumentId, older.id, 'v-title'),
    /That Extraction was not found for this Source Document/)
})
