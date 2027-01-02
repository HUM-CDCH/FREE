import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client } from 'pg'
import { migrate, provisionDatabase } from '../../db/src/postgres-fixture.js'
import { withHeldSourceDocumentLock } from 'db/postgres-test-helpers'
import { accountMethod, articleSettingsSchema, REFERENCE_ARTICLE } from './extraction-method.js'
import type { ExtractionExecution } from './dependencies.js'
import type { RunSingleInput, ScheduleBatchInput } from './types.js'

test('admission commits only durable work, replays it, rolls back a failed enqueue, and waits for an unfinished run', async t => {
  const base = process.env.EXTRACTION_TEST_DATABASE_URL
  if (!base) throw new Error('Set EXTRACTION_TEST_DATABASE_URL to a guarded disposable target.')
  const target = await provisionDatabase(base, `free_test_durable_admission_${randomBytes(5).toString('hex')}`)
  const previousUrl = process.env.DATABASE_URL
  const admin = new Client({ connectionString: target.url })
  let closeRuntime: (() => Promise<void>) | undefined
  t.after(async () => {
    await closeRuntime?.(); await admin.end(); await target.drop()
    if (previousUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousUrl
  })
  await migrate(target.url)
  await admin.connect()
  // Bind the domain pool only after the test has provisioned its own guarded database.
  process.env.DATABASE_URL = target.url
  const { db, pool } = await import('db')
  const { createResearcherExtractionPersistence } = await import('./postgres-persistence.js')
  const { DURABLE_RECONCILE, createDurableRepository } = await import('./durable-repository.js')
  closeRuntime = async () => { await db.close(); await pool.end() }
  const owner = randomUUID(), projectId = randomUUID(), schemaId = randomUUID(), revisionId = randomUUID()
  await admin.query('INSERT INTO public."researcherAccount" (id,"tenantId","objectId","displayName","updatedAt") VALUES ($1,$2,$3,\'Admission test\',now())', [owner, randomUUID(), randomUUID()])
  await admin.query('INSERT INTO public."projectContext" (id,name,"researcherAccountId") VALUES ($1,\'Admission test\',$2)', [projectId, owner])
  const documents: { id: string; revisionId: string }[] = []
  for (let index = 0; index < 4; index++) {
    const id = randomUUID(), sourceRevisionId = randomUUID(), hash = randomBytes(32).toString('hex')
    await admin.query('INSERT INTO public."sourceDocument" (id,"projectContextId","contentSha256","mediaType","originalName") VALUES ($1,$2,$3,\'application/pdf\',$4)', [id, projectId, hash, `source-${index}.pdf`])
    await admin.query('INSERT INTO public."sourceRepresentationRevision" (id,"sourceDocumentId","revisionNumber","artifactReference","artifactSha256","contractVersion","preprocessId","parserName","parserVersion") VALUES ($1,$2,1,$3,$3,\'parsed_document.v2\',$4,\'fixture\',\'1\')', [sourceRevisionId, id, hash, `kei-exp:admission-${index}:g1`])
    documents.push({ id, revisionId: sourceRevisionId })
  }
  // In no batch below, so a single run on it waits for no unfinished Extraction (ADR 0020) until this test makes one.
  const restartSource = documents.pop()!
  const spare = documents.pop()!
  await admin.query('INSERT INTO public."extractionSchema" (id,"projectContextId",name) VALUES ($1,$2,\'Admission test\')', [schemaId, projectId])
  await admin.query('INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope") VALUES ($1,$2,1,\'RESEARCHER_EDIT\',$3,\'document\')', [revisionId, schemaId, { recordDescription: 'One document.', schemaNodes: [{ id: 'title', name: 'title', type: 'string' }] }])
  // A transactional queue probe proves the enqueue boundary without calling a model or starting a worker.
  await admin.query('CREATE SCHEMA admission_test; CREATE TABLE admission_test.queue (id text PRIMARY KEY, name text NOT NULL, input jsonb NOT NULL)')
  const execution: ExtractionExecution = {
    enqueue: async (client, workflow, input) => {
      assert.equal(workflow.workflowName, DURABLE_RECONCILE)
      await client.query('INSERT INTO admission_test.queue VALUES ($1,$2,$3)', [workflow.workflowID, workflow.workflowName, JSON.stringify(input)])
    },
    statuses: async () => new Map(),
  }
  const persistence = createResearcherExtractionPersistence(owner, execution, { database: db })
  const method = accountMethod(null, 'ARTICLE')  // what an account that never applied settings is shown
  const single: RunSingleInput = { kind: 'fresh', extractionId: randomUUID(), sourceRepresentationRevisionId: documents[0].revisionId, schemaRevisionId: revisionId, strategy: 'ARTICLE', method }
  const batch: ScheduleBatchInput = { projectContextId: projectId, schemaRevisionId: revisionId, strategy: 'ARTICLE', method, sourceDocumentIds: documents.map(document => document.id), repetition: 'create-new' }
  const counts = async () => (await admin.query(`SELECT
    (SELECT count(*)::int FROM public.extraction) AS extractions,
    (SELECT count(*)::int FROM public."batchExtraction") AS batches,
    (SELECT count(*)::int FROM extraction_runtime.head) AS heads,
    (SELECT count(*)::int FROM extraction_runtime.dispatch) AS dispatches,
    (SELECT count(*)::int FROM admission_test.queue) AS queued`)).rows[0]
  const admitted = await persistence.scheduleExtraction(single)
  assert.equal(admitted?.disposition, 'created')
  assert.equal(admitted?.extraction.executionStatus, 'QUEUED')
  assert.deepEqual(await counts(), { extractions: 1, batches: 0, heads: 1, dispatches: 1, queued: 1 })
  assert.equal((await persistence.scheduleExtraction(single))?.disposition, 'replayed')
  assert.equal((await counts()).queued, 1)
  const changedArticle=articleSettingsSchema.parse({grounding_overflow:'windows',rendering:'structured'})
  const changedMethod = { ...method, models: { fields: 'instruct' } }
  const beforeRefusals=await counts()
  await assert.rejects(persistence.scheduleExtraction({...single,method:changedMethod}),{code:'extraction_id_conflict'})
  await assert.rejects(persistence.scheduleExtraction({...single,extractionId:randomUUID(),method:changedMethod}),{code:'method_changed'})
  await assert.rejects(persistence.scheduleBatch({...batch,method:changedMethod}),{code:'method_changed'})
  assert.deepEqual(await counts(),beforeRefusals)

  const otherProject=randomUUID(),otherSchema=randomUUID(),otherRevision=randomUUID()
  await admin.query('INSERT INTO public."projectContext" (id,name,"researcherAccountId") VALUES ($1,\'Other Project\',$2)',[otherProject,owner])
  await admin.query('INSERT INTO public."extractionSchema" (id,"projectContextId",name) VALUES ($1,$2,\'Other schema\')',[otherSchema,otherProject])
  await admin.query('INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope") SELECT $1,$2,1,origin,"schemaTree","recordScope" FROM public."schemaRevision" WHERE id=$3',
    [otherRevision,otherSchema,revisionId])
  assert.equal(await persistence.scheduleExtraction({...single,extractionId:randomUUID(),schemaRevisionId:otherRevision}),null)
  assert.equal(await persistence.scheduleBatch({...batch,schemaRevisionId:otherRevision}),null)
  assert.deepEqual(await counts(),beforeRefusals)
  const opened = await persistence.scheduleBatch(batch)
  assert.equal(opened?.disposition, 'created')
  assert.equal(opened?.batch.members.length, 2)
  for (const member of opened!.batch.members) {
    assert.equal(member.executionStatus, 'QUEUED')
    assert.equal(member.currentReview, null)
    assert.ok(member.extractionId)
  }
  assert.deepEqual(await counts(), { extractions: 3, batches: 1, heads: 3, dispatches: 3, queued: 3 })

  const failing = createResearcherExtractionPersistence(owner, {
    ...execution,
    enqueue: async (client, workflow, input) => {
      await execution.enqueue(client, workflow, input)
      throw new Error('Queue commit refused')
    },
  }, { database: db })
  const committed = { extractions: 3, batches: 1, heads: 3, dispatches: 3, queued: 3 }
  assert.deepEqual(await counts(), committed)

  await assert.rejects(failing.scheduleExtraction({ ...single, extractionId: randomUUID(), sourceRepresentationRevisionId: spare.revisionId }), /Queue commit refused/)
  await assert.rejects(failing.scheduleBatch(batch), /Queue commit refused/)
  assert.deepEqual(await counts(), committed)

  let membersEnqueued = 0
  const failSecondMember = createResearcherExtractionPersistence(owner, {
    ...execution,
    enqueue: async (client, workflow, input) => {
      await execution.enqueue(client, workflow, input)
      if (++membersEnqueued === 2) throw new Error('Second member refused')
    },
  }, { database: db })
  await assert.rejects(failSecondMember.scheduleBatch(batch), /Second member refused/)
  assert.equal(membersEnqueued, 2)
  assert.deepEqual(await counts(), committed)

  assert.equal((await persistence.readExtractionAttempt(single.extractionId))?.extractionId, single.extractionId)

  // The pre-durable selection hash is a real occupied identity, but it must neither block native admission nor
  // appear as an empty Batch Extraction. Compute the historical hash independently of the native implementation.
  const equalSelection={...batch,repetition:'reuse-equal-selection' as const}
  const legacyHash=createHash('sha256').update(JSON.stringify([
    projectId,revisionId,'ARTICLE',documents.map(document=>document.id).sort((a,b)=>a.localeCompare(b)),method,
  ])).digest('hex')
  const legacyVariant=(['8','9','a','b'] as const)[parseInt(legacyHash[16]!,16)&3]
  const legacyBatchId=`${legacyHash.slice(0,8)}-${legacyHash.slice(8,12)}-5${legacyHash.slice(13,16)}-${legacyVariant}${legacyHash.slice(17,20)}-${legacyHash.slice(20,32)}`
  await admin.query('INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,\'ARTICLE\',$4)',
    [legacyBatchId,projectId,revisionId,method.settings])
  for(const document of documents) await admin.query('INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings","batchExtractionId") VALUES ($1,$2,$3,$4,\'ARTICLE\',$5,$6)',
    [randomUUID(),document.id,document.revisionId,revisionId,method.settings,legacyBatchId])
  assert.equal(await persistence.readBatch({projectContextId:projectId,batchExtractionId:legacyBatchId}),null)
  assert.ok((await persistence.listBatches(projectId,50))?.every(item=>item.batchExtractionId!==legacyBatchId))
  // The earlier explicit run also qualifies. The newer headless legacy row cannot mask it.
  const nativeBatch=await persistence.scheduleBatch(equalSelection)
  assert.equal(nativeBatch?.disposition,'replayed')
  assert.equal(nativeBatch?.batch.batchExtractionId,opened?.batch.batchExtractionId)
  assert.equal((await counts()).queued,committed.queued)
  assert.notEqual(nativeBatch?.batch.batchExtractionId,legacyBatchId)
  assert.equal(nativeBatch?.batch.members.length,documents.length)
  const afterNativeAdmission=await counts()
  const replayed=await persistence.scheduleBatch({...equalSelection,sourceDocumentIds:[...equalSelection.sourceDocumentIds].reverse()})
  assert.equal(replayed?.disposition,'replayed')
  assert.deepEqual(replayed?.batch,nativeBatch?.batch)
  assert.deepEqual(await counts(),afterNativeAdmission)

  // An exact request cannot replay a row with no live head: the identity is definitively spent, with no upgrade.
  const headlessId=randomUUID()
  await admin.query('INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,$4,\'ARTICLE\',$5)',
    [headlessId,documents[0].id,documents[0].revisionId,revisionId,method.settings])
  const beforeHeadless=await counts()
  await assert.rejects(persistence.scheduleExtraction({...single,extractionId:headlessId}),{code:'extraction_id_conflict'})
  assert.deepEqual(await counts(),beforeHeadless)

  // Reprocessing commits while admission waits for the document row. New work sees the current revision after
  // acquiring that lock; the earlier admitted identity still replays on its original pins.
  const currentRevision=randomUUID()
  await assert.rejects(withHeldSourceDocumentLock(target.url,documents[0].id,
    ()=>persistence.scheduleExtraction({...single,extractionId:randomUUID()}),
    async run=>{await run(`INSERT INTO public."sourceRepresentationRevision"
      (id,"sourceDocumentId","revisionNumber","artifactReference","artifactSha256","contractVersion","preprocessId","parserName","parserVersion")
      SELECT $1,"sourceDocumentId",2,"artifactReference","artifactSha256","contractVersion",'kei-exp:admission-reprocessed:g2',"parserName","parserVersion"
      FROM public."sourceRepresentationRevision" WHERE id=$2`,[currentRevision,documents[0].revisionId])}),
    {code:'source_representation_superseded'})
  assert.equal((await persistence.scheduleExtraction(single))?.disposition,'replayed')
  assert.deepEqual(await counts(),beforeHeadless)

  // An account Apply committed while a new request waits for the document lock refuses the stale method. Identical
  // single and equal-selection batch replays retain their admitted methods after that Apply.
  const savedConfiguration={connections:[],routes:{schemaSuggestion:null,interaction:null},extractionModels:changedMethod.models,
    ingestionModels:{},extractionSettings:{article:changedArticle}}
  assert.deepEqual(accountMethod(savedConfiguration,'ARTICLE'),changedMethod)
  await assert.rejects(withHeldSourceDocumentLock(target.url,documents[1].id,
    ()=>persistence.scheduleExtraction({...single,extractionId:randomUUID(),sourceRepresentationRevisionId:documents[1].revisionId}),
    async run=>{await run('INSERT INTO public."modelConfiguration" ("researcherAccountId",document) VALUES ($1,$2)',
      [owner,savedConfiguration])}),{code:'method_changed'})
  assert.equal((await persistence.scheduleExtraction(single))?.disposition,'replayed')
  assert.equal((await persistence.scheduleBatch(equalSelection))?.disposition,'replayed')
  assert.deepEqual(await counts(),beforeHeadless)
  const changedBatch=await persistence.scheduleBatch({...equalSelection,method:changedMethod})
  assert.equal(changedBatch?.disposition,'created')
  assert.notEqual(changedBatch?.batch.batchExtractionId,nativeBatch?.batch.batchExtractionId)
  assert.equal(changedBatch?.batch.members.length,documents.length)

  // Approving between admissions must not turn an earlier pilot into an ordinary batch after a clock change.
  assert.equal(changedBatch?.batch.trial, true)
  await admin.query('UPDATE public."schemaRevision" SET "stabilisedAt"=$1 WHERE id=$2',['2026-03-01T10:00:00Z',revisionId])
  // A deliberate fresh start becomes the default for this exact set and method.
  const repeat=await persistence.scheduleBatch({...batch,method:changedMethod})
  assert.equal(repeat?.disposition,'created')
  assert.notEqual(repeat?.batch.batchExtractionId,changedBatch?.batch.batchExtractionId)
  const afterRepeat=await counts()
  await admin.query('UPDATE public."batchExtraction" SET "createdAt"=$1 WHERE id=$2',
    ['2026-03-01T09:00:00Z',repeat!.batch.batchExtractionId])
  await admin.query('UPDATE public."batchExtraction" SET "createdAt"=$1 WHERE id=$2',
    ['2026-03-01T11:00:00Z',changedBatch!.batch.batchExtractionId])
  const reopened=await persistence.scheduleBatch({...equalSelection,method:changedMethod,sourceDocumentIds:[...batch.sourceDocumentIds].reverse()})
  assert.equal(reopened?.disposition,'replayed')
  assert.equal(reopened?.batch.batchExtractionId,repeat?.batch.batchExtractionId)
  assert.equal(reopened?.batch.trial,false)
  assert.equal((await persistence.readBatch({projectContextId:projectId,batchExtractionId:changedBatch!.batch.batchExtractionId}))?.trial,true)
  assert.deepEqual((await persistence.listBatches(projectId,2))?.map(row=>row.batchExtractionId),
    [repeat!.batch.batchExtractionId,changedBatch!.batch.batchExtractionId])
  assert.deepEqual(await counts(),afterRepeat)
  assert.equal((await persistence.scheduleBatch(equalSelection))?.batch.batchExtractionId,nativeBatch?.batch.batchExtractionId)
  // A headless row within one millisecond must neither hide its older neighbour nor advance the public cursor.
  const ordered = [repeat!.batch.batchExtractionId, legacyBatchId, changedBatch!.batch.batchExtractionId, nativeBatch!.batch.batchExtractionId]
  for (const [index, id] of ordered.entries()) {
    await admin.query('UPDATE public."batchExtraction" SET "createdAt"=$1, "admissionOrder"=0 WHERE id=$2',
      [`2026-01-01T00:00:00.00100${9 - index}Z`, id])
  }
  const page = async (before?: string) => (await persistence.listBatches(projectId, 1, before))?.map(row => row.batchExtractionId)
  assert.deepEqual(await page(), [ordered[0]])
  assert.deepEqual(await page(ordered[0]), [ordered[2]])
  assert.deepEqual(await page(ordered[2]), [ordered[3]])
  assert.deepEqual(await page(ordered[3]), [])
  assert.deepEqual(await page(randomUUID()), [])
  // A client using the old text reader cannot start work, even under the default account.
  const stale={models:null,settings:{article: REFERENCE_ARTICLE}}
  await assert.rejects(persistence.scheduleExtraction({...single,extractionId:randomUUID(),
    sourceRepresentationRevisionId:documents[1].revisionId,method:stale}),{code:'method_changed'})

  // ADR 0020: a single run waits while the newest Extraction on its revision, a batch member included, is neither
  // Completed nor Stopped, and the refusal names it. An admitted identity still replays.
  const spareRun={...single,sourceRepresentationRevisionId:spare.revisionId,method:changedMethod}
  const settle=(id:string,intent:string,acknowledgement:string)=>
    admin.query('UPDATE extraction_runtime.head SET intent=$2,acknowledgement=$3 WHERE id=$1',[id,intent,acknowledgement])
  const first={...spareRun,extractionId:randomUUID()}
  assert.equal((await persistence.scheduleExtraction(first))?.disposition,'created')
  const beforeUnfinished=await counts()
  for(const [intent,acknowledgement] of [['RUN','QUEUED'],['RUN','RUNNING'],['PAUSE','RUNNING'],['PAUSE','PAUSED'],['RUN','FAILED'],['STOP','RUNNING']]) {
    await settle(first.extractionId,intent,acknowledgement)
    await assert.rejects(persistence.scheduleExtraction({...spareRun,extractionId:randomUUID()}),
      {code:'extraction_in_progress',extractionId:first.extractionId})
  }
  assert.deepEqual(await counts(),beforeUnfinished)
  await settle(first.extractionId,'RUN','COMPLETED')
  // An old terminal run with a future timestamp cannot conceal an unfinished, later admission.
  await admin.query('UPDATE public.extraction SET "createdAt"=now()+interval \'1 hour\' WHERE id=$1',[first.extractionId])
  const member=(await persistence.scheduleBatch({...batch,method:changedMethod,sourceDocumentIds:[spare.id]}))!.batch.members[0]!.extractionId
  await assert.rejects(persistence.scheduleExtraction({...spareRun,extractionId:randomUUID()}),{code:'extraction_in_progress',extractionId:member})
  assert.equal((await persistence.scheduleExtraction(first))?.disposition,'replayed')

  const waiting=async()=>(await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
    AND wait_event_type='Lock' AND query ILIKE '%UPDATE%"sourceDocument"%'`)).rows[0].n as number
  // A Run again with a new method can be the first admission for that selection.
  // Let an ordinary request reach the same document lock before the random-ID run commits.
  const beforeConcurrent = await counts()
  const runAgain = { ...batch, method: changedMethod, sourceDocumentIds: [documents[1].id] }
  let ordinary: ReturnType<typeof persistence.scheduleBatch> | undefined
  const pauseBeforeCommit = createResearcherExtractionPersistence(owner, {
    ...execution,
    enqueue: async (client, workflow, input) => {
      await execution.enqueue(client, workflow, input)
      ordinary = persistence.scheduleBatch({ ...runAgain, repetition: 'reuse-equal-selection' })
      void ordinary.catch(() => {})
      for (const deadline = Date.now() + 10_000; await waiting() === 0;) {
        if (Date.now() >= deadline) throw new Error('The ordinary request did not reach the document lock.')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    },
  }, { database: db })
  const explicit = await pauseBeforeCommit.scheduleBatch(runAgain)
  const concurrent = await ordinary
  assert.equal(explicit?.disposition, 'created')
  assert.equal(concurrent?.disposition, 'replayed')
  assert.equal(concurrent?.batch.batchExtractionId, explicit?.batch.batchExtractionId)
  assert.equal((await counts()).queued, beforeConcurrent.queued + 1)

  // Both runs wait on the document lock before either reads, so the one admitted is the newest the other is refused for.
  await settle(member,'STOP','STOPPED')
  const raced=await withHeldSourceDocumentLock(target.url,spare.id,
    ()=>Promise.allSettled([randomUUID(),randomUUID()].map(extractionId=>persistence.scheduleExtraction({...spareRun,extractionId}))),
    async()=>{for(const deadline=Date.now()+10_000;await waiting()<2 && Date.now()<deadline;) await new Promise(resolve=>setTimeout(resolve,10))})
  const created=raced.flatMap(result=>result.status==='fulfilled' ? [result.value?.extraction.extractionId] : [])
  const refused=raced.flatMap(result=>result.status==='rejected' ? [result.reason] : [])
  assert.equal(created.length,1)
  assert.deepEqual(refused.map(error=>[error.code,error.extractionId]),[['extraction_in_progress',created[0]]])
  await settle(created[0]!,'RUN','COMPLETED')
  const last=await persistence.scheduleExtraction({...spareRun,extractionId:randomUUID()})
  assert.equal(last?.disposition,'created')

  await settle(last!.extraction.extractionId,'RUN','COMPLETED')
  await admin.query('UPDATE public."modelConfiguration" SET document=$2 WHERE "researcherAccountId"=$1',
    [owner,{...savedConfiguration,extractionModels:{},extractionSettings:{}}])
  await assert.rejects(persistence.scheduleExtraction({...spareRun,extractionId:randomUUID(),method:stale}),{code:'method_changed'})
  const admittedRequest={...spareRun,extractionId:randomUUID(),method}
  const result=await persistence.scheduleExtraction(admittedRequest)
  assert.equal(result?.disposition,'created')
  const pin = (await admin.query('SELECT e."requestedSettings",s.resolved FROM public.extraction e JOIN extraction_runtime.selection s ON s."extractionId"=e.id WHERE e.id=$1',
    [result!.extraction.extractionId])).rows[0]
  assert.deepEqual(pin.requestedSettings,{reader:'vision-v1'})
  assert.deepEqual(pin.resolved.options,{strategy:'article',reader:'vision-v1'})
  const id = result!.extraction.extractionId
  const repository = createDurableRepository(owner, pool)
  await settle(id, 'PAUSE', 'PAUSED')
  const head = await repository.read(id)
  const input = {expectedVersion: head.controlVersion, schemaRevisionId: revisionId}
  const source = (await admin.query(`SELECT h."sourcePin", d."contentSha256" FROM extraction_runtime.head h
    JOIN public."sourceRepresentationRevision" r ON r.id=h."sourceRevisionId"
    JOIN public."sourceDocument" d ON d.id=r."sourceDocumentId" WHERE h.id=$1`, [id])).rows[0]
  assert.equal(source.sourcePin.sourceSha256, source.contentSha256)
  await assert.rejects(repository.saveSelection(id, {...input, method:stale}), /Changing the reader/)
  assert.equal((await repository.read(id)).pendingSelection, null)
  await admin.query(`INSERT INTO extraction_runtime.effective (id,configuration,digest)
    SELECT "selectionId", $2, $3 FROM extraction_runtime.head WHERE id=$1`,
    [id, {options:pin.resolved.options}, 'a'.repeat(64)])
  const next = await repository.saveSelection(id, {...input, method:changedMethod})
  await repository.adoptSelection(id, {selectionId:next.selectionId, expectedVersion:next.controlVersion, reprocessValueIds:[]})
  const adopted = (await admin.query(`SELECT h.generation, s.resolved, p.manifest FROM extraction_runtime.head h
    JOIN extraction_runtime.selection s ON s.id=h."selectionId"
    JOIN extraction_runtime.plan p ON p."extractionId"=h.id AND p.generation=h.generation
    WHERE h.id=$1 AND p.stage='historical-coverage'`, [id])).rows[0]
  assert.equal(adopted.generation, 2)
  assert.equal(adopted.manifest.selectionId, next.selectionId)
  assert.deepEqual(adopted.resolved.options, {...pin.resolved.options, models:changedMethod.models})

  await t.test('restart and dispatch commit together, preserving the original on conflicts or a failed enqueue', async () => {
    const archivedSchema = randomUUID(), archivedRevision = randomUUID()
    await admin.query(`INSERT INTO public."extractionSchema" (id,"projectContextId",name) VALUES ($1,$2,'Old template')`,
      [archivedSchema, projectId])
    await admin.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
      SELECT $1,$2,1,origin,"schemaTree","recordScope" FROM public."schemaRevision" WHERE id=$3`,
      [archivedRevision, archivedSchema, revisionId])
    const original = { ...admittedRequest, schemaRevisionId: archivedRevision,
      sourceRepresentationRevisionId: restartSource.revisionId, extractionId: randomUUID() }
    assert.equal((await persistence.scheduleExtraction(original))?.disposition, 'created')
    await settle(original.extractionId, 'PAUSE', 'PAUSED')
    const state = async () => (await admin.query(`SELECT "controlVersion",acknowledgement,"pendingSelectionId"
      FROM extraction_runtime.head WHERE id=$1`, [original.extractionId])).rows[0]
    const before = await state()
    const beforeCounts = await counts()
    const restart = { extractionId: original.extractionId, expectedVersion: before.controlVersion }
    const replacement = { ...original, schemaRevisionId: revisionId, extractionId: randomUUID(), restart }
    await assert.rejects(failing.scheduleExtraction(replacement), /Queue commit refused/)
    assert.deepEqual(await state(), before)
    assert.deepEqual(await counts(), beforeCounts)
    await assert.rejects(persistence.scheduleExtraction({ ...replacement, method: changedMethod }), { code: 'method_changed' })
    await assert.rejects(persistence.scheduleExtraction({ ...replacement, restart: { ...restart, expectedVersion: restart.expectedVersion + 1 } }),
      { code: 'invalid_extraction_pins' })
    await assert.rejects(withHeldSourceDocumentLock(target.url, restartSource.id,
      () => persistence.scheduleExtraction(replacement),
      run => run('UPDATE extraction_runtime.head SET "pendingSelectionId"="selectionId" WHERE id=$1', [original.extractionId])),
    { code: 'invalid_extraction_pins' })
    assert.ok((await state()).pendingSelectionId)
    await admin.query('UPDATE extraction_runtime.head SET "pendingSelectionId"=NULL WHERE id=$1', [original.extractionId])
    assert.deepEqual(await state(), before)
    assert.deepEqual(await counts(), beforeCounts)

    const batchRequest = { ...batch, method, sourceDocumentIds: [restartSource.id] }
    const concurrent = (await persistence.scheduleBatch(batchRequest))!.batch.members[0]!.extractionId
    await admin.query('UPDATE public.extraction SET "createdAt"=$2 WHERE id=$1', [original.extractionId, '2010-01-01'])
    await assert.rejects(persistence.scheduleExtraction(replacement), { code: 'extraction_in_progress', extractionId: concurrent })
    assert.deepEqual(await state(), before)
    await settle(concurrent, 'STOP', 'STOPPED')

    const accepted = await Promise.all([persistence.scheduleExtraction(replacement), persistence.scheduleExtraction(replacement)])
    assert.deepEqual(accepted.map(result => result?.disposition).sort(), ['created', 'replayed'])
    assert.deepEqual(await state(), { ...before, controlVersion: before.controlVersion + 1, acknowledgement: 'STOPPED' })
    assert.equal((await counts()).queued, beforeCounts.queued + 2)
    assert.equal((await persistence.scheduleBatch(batchRequest))?.disposition, 'created', 'a later batch can still overlap')
    await assert.rejects(persistence.scheduleExtraction({ ...replacement, restart: undefined }), { code: 'extraction_id_conflict' })
    await assert.rejects(persistence.scheduleExtraction({ ...replacement, restart: { ...restart, extractionId: concurrent } }),
      { code: 'extraction_id_conflict' })
    await assert.rejects(persistence.scheduleExtraction({ ...original, restart }), { code: 'extraction_id_conflict' })
    assert.equal((await persistence.scheduleExtraction(replacement))?.disposition, 'replayed')

    // Removing the original template and collecting its runtime head must not
    // change the idempotency key of the replacement on a surviving template.
    await admin.query('DELETE FROM public.extraction WHERE id=$1', [original.extractionId])
    await admin.query('DELETE FROM public."extractionSchema" WHERE id=$1', [archivedSchema])
    assert.equal((await admin.query('DELETE FROM extraction_runtime.head WHERE id=$1', [original.extractionId])).rowCount, 1)
    const surviving = await counts()
    assert.equal((await persistence.scheduleExtraction(replacement))?.disposition, 'replayed')
    await assert.rejects(persistence.scheduleExtraction({ ...replacement, restart: undefined }), { code: 'extraction_id_conflict' })
    await assert.rejects(persistence.scheduleExtraction({ ...replacement, restart: { ...restart, expectedVersion: restart.expectedVersion + 1 } }),
      { code: 'extraction_id_conflict' })
    assert.deepEqual(await counts(), surviving)
  })

  // Another tab saves the template while a new batch waits on a document.
  // Neither that batch nor a fresh single can start on the old revision.
  await settle(admittedRequest.extractionId,'RUN','COMPLETED')
  const beforeRevision=await counts()
  const nextRevision=randomUUID()
  await assert.rejects(withHeldSourceDocumentLock(target.url,spare.id,
    ()=>persistence.scheduleBatch({...batch,sourceDocumentIds:[spare.id],method}),
    async run=>{await run(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
      SELECT $1,"extractionSchemaId",2,origin,"schemaTree","recordScope" FROM public."schemaRevision" WHERE id=$2`,
      [nextRevision,revisionId])}),{code:'invalid_extraction_pins'})
  await assert.rejects(persistence.scheduleExtraction({...admittedRequest,extractionId:randomUUID()}),{code:'invalid_extraction_pins'})
  assert.equal((await persistence.scheduleExtraction(admittedRequest))?.disposition,'replayed')
  assert.equal((await persistence.scheduleBatch(equalSelection))?.disposition,'replayed')
  assert.deepEqual(await counts(),beforeRevision)
  assert.equal((await persistence.scheduleExtraction({...admittedRequest,extractionId:randomUUID(),schemaRevisionId:nextRevision}))?.disposition,'created')
})
