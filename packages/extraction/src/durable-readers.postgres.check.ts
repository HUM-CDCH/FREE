import { REFERENCE_ARTICLE } from './extraction-method.js'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client, Pool } from 'pg'
import { createDisposableRuntime } from 'db/postgres-test-helpers'
import { migrate, provisionDatabase, seedResearchPins, ARTICLE_TREE, CATALOG_TREE } from '../../db/src/postgres-fixture.js'
import { accountMethod } from './extraction-method.js'

/** Readers show durable Extractions only, to their owner only; fresh admission creates native coordination. */
test('durable readers ignore head-less rows, conceal another researcher\'s Extraction, and admit fresh durable single and batch work', async t => {
  const base = process.env.EXTRACTION_TEST_DATABASE_URL
  if (!base) throw new Error('Set EXTRACTION_TEST_DATABASE_URL to a guarded disposable target.')
  const target = await provisionDatabase(base, `free_test_durable_readers_${randomBytes(5).toString('hex')}`)
  const admin = new Client({ connectionString: target.url }), source = new Pool({ connectionString: target.url, max: 4 })
  const previousUrl = process.env.DATABASE_URL
  let closeDomainPool: (() => Promise<void>) | undefined
  t.after(async () => {
    await closeDomainPool?.(); await source.end(); await admin.end(); await target.drop()
    if (previousUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousUrl
  })
  await migrate(target.url); await admin.connect()
  process.env.DATABASE_URL = target.url
  const { db, pool, stableJson } = await import('db')
  closeDomainPool = async () => { await db.close(); await pool.end() }
  const { createDurableRepository, initializeDurableExtraction, DURABLE_RECONCILE } = await import('./durable-repository.js')
  const { createResearcherExtractionPersistence } = await import('./postgres-persistence.js')
  // Public Extraction rows from before durable execution: published, reviewed and batch members, none with a head.
  const history = await seedResearchPins(admin)
  await admin.query('CREATE SCHEMA reader_test; CREATE TABLE reader_test.queue (id text PRIMARY KEY, input jsonb NOT NULL)')
  const execution: import('./dependencies.js').ExtractionExecution = {
    enqueue: async (client, workflow, input) => {
      assert.equal(workflow.workflowName, DURABLE_RECONCILE)
      await client.query('INSERT INTO reader_test.queue VALUES ($1,$2)', [workflow.workflowID, JSON.stringify(input)])
    },
    statuses: async () => new Map<string, string>(),
  }
  const owner = createResearcherExtractionPersistence(history.accountId, execution, { database: createDisposableRuntime(source) })
  const d1 = history.documents.d1

  assert.deepEqual(await owner.readDocumentExtractions({ sourceDocumentId: d1.sourceDocumentId }),
    { sourceRepresentationRevisionId: d1.sourceRepresentationRevisionId, latestAttempt: null, latestReviewed: null })
  assert.equal(await owner.readExtractionAttempt(randomUUID()), null)
  assert.equal(await owner.readBatch({ projectContextId: history.projectContextId, batchExtractionId: randomUUID() }), null)
  assert.deepEqual(await owner.listBatches(history.projectContextId, 50), [])

  const id = randomUUID()
  const representation = (await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1', [d1.sourceRepresentationRevisionId])).rows[0]
  await admin.query('INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,$4,\'ARTICLE\',$5)',
    [id, d1.sourceDocumentId, d1.sourceRepresentationRevisionId, history.revisions.article, { article: REFERENCE_ARTICLE }])
  await admin.query('BEGIN')
  try {
    await initializeDurableExtraction(admin as never, id, { projectContextId: history.projectContextId, sourceRepresentationRevisionId: d1.sourceRepresentationRevisionId,
      schemaRevisionId: history.revisions.article, schemaTree: ARTICLE_TREE, strategy: 'ARTICLE', preprocessId: representation.preprocessId,
      requestedModels: null, requestedSettings: { article: REFERENCE_ARTICLE } })
    await admin.query('COMMIT')
  } catch (error) { await admin.query('ROLLBACK'); throw error }
  const listed = await owner.readDocumentExtractions({ sourceDocumentId: d1.sourceDocumentId })
  assert.equal(listed?.latestAttempt?.extractionId, id)
  assert.equal(listed?.latestAttempt?.executionStatus, 'QUEUED')
  assert.equal(listed?.latestReviewed, null)
  const scoped = await owner.readDocumentExtractions({ sourceDocumentId: d1.sourceDocumentId, extractionSchemaId: randomUUID() })
  assert.equal(scoped?.latestAttempt, null)
  assert.equal(scoped?.newestAttempt?.extractionId, id)
  assert.equal((await owner.readExtractionAttempt(id))?.finalizedReview, null)

  const stranger = randomUUID()
  await admin.query('INSERT INTO public."researcherAccount" (id,"tenantId","objectId","displayName","updatedAt") VALUES ($1,$2,$3,\'Stranger\',now())',
    [stranger, randomUUID(), randomUUID()])
  const other = createResearcherExtractionPersistence(stranger, execution, { database: createDisposableRuntime(source) })
  assert.equal(await other.readExtractionAttempt(id), null)
  assert.equal(await other.readDocumentExtractions({ sourceDocumentId: d1.sourceDocumentId }), null)
  assert.equal(await other.readBatch({ projectContextId: history.projectContextId, batchExtractionId: randomUUID() }), null)

  const rows = async () => (await admin.query('SELECT count(*)::int AS n FROM public.extraction')).rows[0].n as number
  const heads = async () => (await admin.query('SELECT count(*)::int AS n FROM extraction_runtime.head')).rows[0].n as number
  const before = { rows: await rows(), heads: await heads() }
  await admin.query('UPDATE public."schemaRevision" SET "recordScope"=$2 WHERE id=$1', [history.revisions.article, 'document'])
  const method = accountMethod(null, 'ARTICLE')  // what an account that never applied settings is shown
  // A single run waits while the newest Extraction on its revision is unfinished (ADR 0020).
  await admin.query('UPDATE extraction_runtime.head SET acknowledgement=\'COMPLETED\' WHERE id=$1', [id])
  const admitted = await owner.scheduleExtraction({ kind: 'fresh', extractionId: randomUUID(), sourceRepresentationRevisionId: d1.sourceRepresentationRevisionId,
    schemaRevisionId: history.revisions.article, strategy: 'ARTICLE', method })
  assert.equal(admitted?.disposition, 'created')
  assert.equal(admitted?.extraction.executionStatus, 'QUEUED')
  const batch = await owner.scheduleBatch({ projectContextId: history.projectContextId, schemaRevisionId: history.revisions.article, strategy: 'ARTICLE',
    method, sourceDocumentIds: [d1.sourceDocumentId], repetition: 'create-new' })
  assert.equal(batch?.disposition, 'created')
  assert.equal(batch?.batch.members.length, 1)
  assert.equal(batch?.batch.members[0].executionStatus, 'QUEUED')
  assert.equal(batch?.batch.members[0].completed, false)
  assert.deepEqual({ rows: await rows(), heads: await heads() }, { rows: before.rows + 2, heads: before.heads + 2 })
  const queued = (await admin.query('SELECT id FROM reader_test.queue ORDER BY id')).rows.map(row => row.id)
  assert.deepEqual(queued, [admitted!.extraction.extractionId, batch!.batch.members[0].extractionId].map(id => `durable-dispatch:${id}`).sort())

  // Three heads share two current-cut versions. A malformed historical payload must never be loaded by a summary,
  // and the latest named finalization remains independent of a finalization of the current cut.
  const {readRuntimeHeads,readDurableSummaries}=await import('./postgres-attempts.js')
  const nativeIds=[id,admitted!.extraction.extractionId,batch!.batch.members[0].extractionId]
  const runtime=createDisposableRuntime(source)
  let nativeHeads=await readRuntimeHeads(runtime.orm,nativeIds)
  for(let index=0;index<nativeIds.length;index++) {
    const extractionId=nativeIds[index],head=nativeHeads.get(extractionId)!,version=index===2?1:2
    const node=ARTICLE_TREE.schemaNodes[0]
    const value={id:'value',recordId:'record',fieldId:node.id,path:['records',0,node.name],selectionId:head.selectionId,
      schemaRevisionId:history.revisions.article,node,modelValue:'Saved value',evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}
    // The batch member's cut also found nothing for one value: its summary counts it as missing.
    const values=index===1?[value,{...value,id:'second-value',schemaRevisionId:history.revisions.catalog}]
      :index===2?[value,{...value,id:'missing-value',modelValue:null,processing:'absent'}]:[value]
    if(index===0) await admin.query(`INSERT INTO extraction_runtime.snapshot
      (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,1,$3,$4,$5,'{}')`,
      [randomUUID(),extractionId,head.selectionId,'a'.repeat(64),JSON.stringify([{historical:'not summary metadata'}])])
    await admin.query(`INSERT INTO extraction_runtime.snapshot
      (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,$3,$4,$5,$6,'{}')`,
      [randomUUID(),extractionId,version,head.selectionId,'b'.repeat(64),JSON.stringify(values)])
    await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=$2 WHERE id=$1',[extractionId,version])
    await admin.query(`INSERT INTO extraction_runtime.finalization
      (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest","createdAt") VALUES ($1,$2,$3,0,$4,$5)`,
      [randomUUID(),extractionId,version,'c'.repeat(64),'2026-10-05T01:00:00Z'])
    if(index===0) await admin.query(`INSERT INTO extraction_runtime.finalization
      (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest","createdAt") VALUES ($1,$2,1,1,$3,$4)`,
      [randomUUID(),extractionId,'d'.repeat(64),'2026-10-05T02:00:00Z'])
  }
  nativeHeads=await readRuntimeHeads(runtime.orm,nativeIds)
  let checkouts=0
  const acquired=()=>{checkouts++}
  source.on('acquire',acquired)
  let summaries:Awaited<ReturnType<typeof readDurableSummaries>>
  try{summaries=await readDurableSummaries(runtime.orm,nativeHeads)}finally{source.off('acquire',acquired)}
  assert.ok(checkouts<=3,`Current-cut summaries used ${checkouts} pool checkouts for three heads sharing two versions.`)
  assert.equal(summaries.get(id)?.review?.snapshotVersion,2)
  assert.equal(summaries.get(id)?.finalizedReview?.snapshotVersion,1)
  assert.equal(summaries.get(admitted!.extraction.extractionId)?.reviewable,true)
  assert.equal(summaries.get(admitted!.extraction.extractionId)?.review,null)
  assert.deepEqual(nativeIds.map(each=>summaries.get(each)?.missing),[0,0,1])
  // History's list counts each snapshot's values without loading them; the audit's full history still holds them.
  const durable=createDurableRepository(history.accountId,source)
  const versions=await durable.historySummary(id)
  assert.deepEqual(versions.snapshots.map(({version,valueCount})=>({version,valueCount})),[{version:1,valueCount:1},{version:2,valueCount:1}])
  assert.equal(versions.finalizations.length,2)
  assert.equal(Object.hasOwn(versions.snapshots[0],'values'),false)
  assert.deepEqual((await durable.history(id)).snapshots[0].values,[{historical:'not summary metadata'}])
  assert.equal(summaries.get(batch!.batch.members[0].extractionId)?.review?.schemaRevisionId,history.revisions.article)

  // Producing revisions survive adoption and historical reads; metadata covers the full cut before pagination.
  const nextSchema=randomUUID()
  await admin.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
    SELECT $1,"extractionSchemaId",2,'RESEARCHER_EDIT',"schemaTree",'document' FROM public."schemaRevision" WHERE id=$2`,[nextSchema,history.revisions.article])
  const original=await durable.read(id)
  assert.equal(original.schemaRevisions.find(revision=>revision.schemaRevisionId===history.revisions.article)?.revisionNumber,1)
  // This fixture was admitted with the historical reader. A new revision must keep that pin.
  const saved=await durable.saveSelection(id,{expectedVersion:original.controlVersion,schemaRevisionId:nextSchema,
    method:{models:null,settings:{article:REFERENCE_ARTICLE}}})
  const pending=await durable.read(id)
  assert.equal(pending.selection.id,original.selection.id)
  assert.equal(pending.pendingSelection.id,saved.selectionId)
  assert.equal(pending.schemaRevisions.find(revision=>revision.schemaRevisionId===nextSchema)?.revisionNumber,2)
  await durable.adoptSelection(id,{expectedVersion:pending.controlVersion,selectionId:saved.selectionId,reprocessValueIds:[]})
  const adopted=await durable.read(id)
  assert.equal(adopted.selection.schemaRevisionId,nextSchema)
  const historical=await durable.page(id,{snapshotVersion:2})
  assert.equal(historical.schemaRevisionId,history.revisions.article)
  assert.equal(historical.values[0].schemaRevisionId,history.revisions.article)
  const originalValue=(await admin.query('SELECT values FROM extraction_runtime.snapshot WHERE "extractionId"=$1 AND version=2',[id])).rows[0].values[0]
  const mixed=[originalValue,{...originalValue,id:'new-value',selectionId:saved.selectionId,schemaRevisionId:nextSchema,modelValue:'New reading'}]
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
    VALUES ($1,$2,3,$3,$4,$5,'{}')`,[randomUUID(),id,saved.selectionId,'e'.repeat(64),JSON.stringify(mixed)])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=3 WHERE id=$1',[id])
  const firstPage=await durable.page(id,{limit:1})
  assert.equal(firstPage.values.length,1)
  assert.equal(firstPage.total,2)
  assert.equal(firstPage.schemaRevisionId,nextSchema)
  assert.deepEqual(firstPage.schemaRevisions.map(revision=>revision.revisionNumber),[1,2])
  assert.deepEqual((await durable.historySummary(id)).schemaRevisions,firstPage.schemaRevisions)
  assert.deepEqual((await durable.history(id)).schemaRevisions,firstPage.schemaRevisions)
  const otherDurable=createDurableRepository(stranger,source)
  for(const read of [()=>otherDurable.read(id),()=>otherDurable.page(id),()=>otherDurable.historySummary(id)])
    await assert.rejects(read,/That Extraction was not found/)

  // Completion comes from attempt history after Stop changes the visible acknowledgement.
  const memberId=batch!.batch.members[0].extractionId
  await admin.query('UPDATE extraction_runtime.attempt SET outcome=\'COMPLETED\' WHERE id=$1',[nativeHeads.get(memberId)!.attemptId])
  await admin.query('UPDATE extraction_runtime.head SET intent=\'STOP\',acknowledgement=\'STOPPED\' WHERE id=$1',[memberId])
  const stoppedBatch=await owner.readBatch({projectContextId:history.projectContextId,batchExtractionId:batch!.batch.batchExtractionId})
  assert.equal(stoppedBatch?.members[0].executionStatus,'STOPPED')
  assert.equal(stoppedBatch?.members[0].completed,true)
  // Discovery starts survive its transient events: the partial and final plans expose the exact canonical segment
  // and canonical recordId.
  const current=await durable.read(id)
  const recIdOf=(scope:unknown)=>createHash('sha256').update(stableJson(['record',current.sourceRevisionId,scope])).digest('hex')
  const scope0=[{segment:'p3_s9',start:0,end:12}]
  const scope1=[{segment:'p4_s0',start:0,end:20}]
  const manifest={selectionId:current.selection.id,units:[{ordinal:0,scope:scope0}]}
  await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
    VALUES ($1,$2,1,$3,$4,$5)`,[randomUUID(),id,`unified-prefix:${current.attempt!.id}:1`,'f'.repeat(64),JSON.stringify(manifest)])
  assert.deepEqual((await durable.read(id)).records,[{ordinal:0,page:3,segment:'p3_s9',ranges:scope0,recordId:recIdOf(scope0)}])
  assert.equal((await durable.read(id)).recordsFinal,false)
  const final={...manifest,units:[...manifest.units,{ordinal:1,scope:scope1}]}
  await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
    VALUES ($1,$2,1,'unified-records',$3,$4)`,[randomUUID(),id,'a'.repeat(64),JSON.stringify(final)])
  assert.deepEqual((await durable.read(id)).records,[
    {ordinal:0,page:3,segment:'p3_s9',ranges:scope0,recordId:recIdOf(scope0)},
    {ordinal:1,page:4,segment:'p4_s0',ranges:scope1,recordId:recIdOf(scope1)},
  ])
  assert.equal((await durable.read(id)).recordsFinal,true)
  // R6-10: Adoption retaining page 1 (ordinal 0) while reprocessing only page 2 (ordinal 1) reconciles displayed
  // scopes by canonical recordId and visible snapshot ordinal even if a plan lists only page 2 at ordinal 0.
  const page1Scope=[{segment:'p1_s0',start:0,end:10}]
  const page2Scope=[{segment:'p2_s0',start:0,end:10}]
  const rid1=recIdOf(page1Scope),rid2=recIdOf(page2Scope)
  const adoptValues=[
    {...originalValue,id:'adopt-1',recordId:rid1,path:['records',0,'title'],modelValue:'Page 1'},
    {...originalValue,id:'adopt-2',recordId:rid2,path:['records',1,'title'],modelValue:'Page 2'},
  ]
  const adoptCoverage={completedScopes:{
    k1:{scope:page1Scope,scopes:[page1Scope],primary:page1Scope},
    k2:{scope:page2Scope,scopes:[page2Scope],primary:page2Scope},
  }}
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
    VALUES ($1,$2,4,$3,$4,$5,$6)`,[randomUUID(),id,current.selection.id,'b'.repeat(64),JSON.stringify(adoptValues),JSON.stringify(adoptCoverage)])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=4 WHERE id=$1',[id])
  const reprocessOnlyPlan={selectionId:current.selection.id,units:[{ordinal:0,scope:page2Scope}]}
  await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
    VALUES ($1,$2,2,'unified-records',$3,$4)`,[randomUUID(),id,'c'.repeat(64),JSON.stringify(reprocessOnlyPlan)])
  assert.deepEqual((await durable.read(id)).records,[
    {ordinal:0,page:1,segment:'p1_s0',ranges:page1Scope,recordId:rid1},
    {ordinal:1,page:2,segment:'p2_s0',ranges:page2Scope,recordId:rid2,entryOrdinal:0},
  ])
  // R7-11: Ordinary live adoption with retained page 1 (ordinal 0) and newly discovered pages 2 & 3 at discovery
  // entry indices 0 & 1 preserves `entryOrdinal` for BOTH v13 reconciled plans and historical immutable plans.
  const page3Scope=[{segment:'p3_s0',start:0,end:10}]
  const rid3=recIdOf(page3Scope)
  const snapOnlyPage1=[{...originalValue,id:'adopt-only-1',recordId:rid1,path:['records',0,'title'],modelValue:'Page 1'}]
  const covOnlyPage1={completedScopes:{k1:{scope:page1Scope,scopes:[page1Scope],primary:page1Scope}}}
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
    VALUES ($1,$2,5,$3,$4,$5,$6)`,[randomUUID(),id,current.selection.id,'d'.repeat(64),JSON.stringify(snapOnlyPage1),JSON.stringify(covOnlyPage1)])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=5 WHERE id=$1',[id])
  // Historical immutable plan listing only pages 2 & 3 at ordinals 0 & 1:
  const histLivePlan={selectionId:current.selection.id,units:[{ordinal:0,scope:page2Scope},{ordinal:1,scope:page3Scope}]}
  await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
    VALUES ($1,$2,3,'unified-records',$3,$4)`,[randomUUID(),id,'e'.repeat(64),JSON.stringify(histLivePlan)])
  assert.deepEqual((await durable.read(id)).records,[
    {ordinal:0,page:1,segment:'p1_s0',ranges:page1Scope,recordId:rid1},
    {ordinal:1,page:2,segment:'p2_s0',ranges:page2Scope,recordId:rid2,entryOrdinal:0},
    {ordinal:2,page:3,segment:'p3_s0',ranges:page3Scope,recordId:rid3,entryOrdinal:1},
  ])
  // v13 reconciled plan carrying explicit entryOrdinal on active discovery entries:
  const v13LivePlan={selectionId:current.selection.id,units:[
    {ordinal:0,scope:page1Scope},{ordinal:1,scope:page2Scope,entryOrdinal:0},{ordinal:2,scope:page3Scope,entryOrdinal:1},
  ]}
  await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
    VALUES ($1,$2,4,'unified-records',$3,$4)`,[randomUUID(),id,'9'.repeat(64),JSON.stringify(v13LivePlan)])
  assert.deepEqual((await durable.read(id)).records,[
    {ordinal:0,page:1,segment:'p1_s0',ranges:page1Scope,recordId:rid1},
    {ordinal:1,page:2,segment:'p2_s0',ranges:page2Scope,recordId:rid2,entryOrdinal:0},
    {ordinal:2,page:3,segment:'p3_s0',ranges:page3Scope,recordId:rid3,entryOrdinal:1},
  ])
  // Authentic, isolated Catalog regressions (R9-09, R9-10, R9-11, R10-07, R10-09, R10-11):
  // Each lifecycle scenario uses its own dedicated CATALOG Extraction with valid plan manifests, finalized
  // input envelopes, complete effective configurations, and non-overlapping snapshots (no cross-scenario leaks).
  const d2=history.documents.d2
  const d2Rep=(await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',[d2.sourceRepresentationRevisionId])).rows[0]
  const catalogSettings=accountMethod(null,'CATALOG').settings
  const catNode=CATALOG_TREE.schemaNodes[0]
  const createCatalog=async (settings:unknown=catalogSettings,models:unknown=null)=> {
    const cid=randomUUID()
    await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedModels","requestedSettings")
      VALUES ($1,$2,$3,$4,'CATALOG',$5,$6)`,[cid,d2.sourceDocumentId,d2.sourceRepresentationRevisionId,history.revisions.catalog,models,settings])
    await admin.query('BEGIN')
    try {
      await initializeDurableExtraction(admin as never,cid,{projectContextId:history.projectContextId,sourceRepresentationRevisionId:d2.sourceRepresentationRevisionId,
        schemaRevisionId:history.revisions.catalog,schemaTree:CATALOG_TREE,strategy:'CATALOG',preprocessId:d2Rep.preprocessId,
        requestedModels:models,requestedSettings:settings})
      await admin.query('COMMIT')
    } catch (error) { await admin.query('ROLLBACK'); throw error }
    const init=await durable.read(cid)
    const recIdOfScope=(scope:unknown)=>createHash('sha256').update(stableJson(['record',init.sourceRevisionId,scope])).digest('hex')
    const makeVal=(overrides:Record<string,unknown>)=>({
      id:'cat-v1',recordId:recIdOfScope(page1Scope),fieldId:catNode.id,path:['records',0,catNode.name],selectionId:init.selection.id,
      schemaRevisionId:history.revisions.catalog,node:catNode,modelValue:'Catalog value',evidence:[],grounding:'ungrounded',processing:'saved',lineage:[],...overrides,
    })
    return {cid,init,recIdOfScope,makeVal,sourceGeneration:String(init.source.generation)}
  }

  // Scenario 1 (R9-09): Completed historical-only Catalog adoption with a PRESENT acknowledged attemptId and NO
  // current-selection plan reports recordsFinal=true; RUNNING without a plan stays recordsFinal=false.
  {
    const {cid,init,recIdOfScope,makeVal}=await createCatalog()
    const catRid1=recIdOfScope(page1Scope)
    const snapVals=[makeVal({id:'cat-adopt-1',recordId:catRid1,path:['records',0,'name'],modelValue:'Page 1'})]
    const snapCov={completedScopes:{k1:{scope:page1Scope,scopes:[page1Scope],primary:page1Scope}}}
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,1,$3,extraction_runtime.content_hash(jsonb_build_object('values',$4::jsonb,'coverage',$5::jsonb)),$4,$5)`,
      [randomUUID(),cid,init.selection.id,JSON.stringify(snapVals),JSON.stringify(snapCov)])
    const histOnlySel=randomUUID(),histOnlyAttempt=randomUUID()
    await admin.query(`INSERT INTO extraction_runtime.selection (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
      SELECT $1,"extractionId",ordinal+1,"schemaRevisionId","schemaHash","schemaTree",method,resolved,$2 FROM extraction_runtime.selection WHERE id=$3`,
      [histOnlySel,randomUUID().replace(/-/g,'')+'0'.repeat(32),init.selection.id])
    await admin.query(`INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId",outcome) VALUES ($1,$2,$3,2,$4,'COMPLETED')`,
      [histOnlyAttempt,cid,histOnlySel,`wf-${histOnlyAttempt}`])
    await admin.query(`UPDATE extraction_runtime.head SET "selectionId"=$1,"attemptId"=$2,fence=2,"snapshotVersion"=1,acknowledgement='COMPLETED',intent='RUN',generation=2 WHERE id=$3`,
      [histOnlySel,histOnlyAttempt,cid])
    const completedRead=await durable.read(cid)
    assert.equal(completedRead.strategy,'CATALOG')
    assert.equal(completedRead.attempt?.id,histOnlyAttempt)
    assert.equal(completedRead.recordsFinal,true)
    assert.deepEqual(completedRead.records,[
      {ordinal:0,page:1,segment:'p1_s0',ranges:page1Scope,recordId:catRid1},
    ])
    await admin.query(`UPDATE extraction_runtime.attempt SET outcome=NULL WHERE id=$1`,[histOnlyAttempt])
    await admin.query(`UPDATE extraction_runtime.head SET acknowledgement='RUNNING' WHERE id=$1`,[cid])
    assert.equal((await durable.read(cid)).recordsFinal,false)
  }

  // Scenario 2 (R9-10 + R10-07 + R11-09): Split prefix A ([0,9)) -> B ([0,4)) & C ([5,9)) under a new selection
  // constructs capture/input/plan/effective through the ACTUAL SQL runtime routines (`claim`, `resolve_selection`,
  // `publish_plan`, `capture_unit`, `finalize_input`, `begin_call`) with generation-2 `historical-coverage`, and
  // verifies BOTH completion orders (B saved at 1 while C reads, AND C saved at 2 while B reads) keep [A0, B1, C2].
  const splitScopeA=[{segment:'p1_s0',start:0,end:9}]
  const splitScopeB=[{segment:'p1_s0',start:0,end:4}]
  const splitScopeC=[{segment:'p1_s0',start:5,end:9}]
  for (const firstSaved of ['B', 'C'] as const) {
    const {cid,init,recIdOfScope,makeVal,sourceGeneration}=await createCatalog()
    const ridA=recIdOfScope(splitScopeA),ridB=recIdOfScope(splitScopeB),ridC=recIdOfScope(splitScopeC)
    const snap1Id=randomUUID()
    const snap1Vals=[makeVal({id:'split-a',recordId:ridA,selectionId:init.selection.id,path:['records',0,'name'],modelValue:'Hill Lake'})]
    const snap1Cov={completedScopes:{ka:{scope:splitScopeA,scopes:[splitScopeA],primary:splitScopeA}}}
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,1,$3,extraction_runtime.content_hash(jsonb_build_object('values',$4::jsonb,'coverage',$5::jsonb)),$4,$5)`,
      [snap1Id,cid,init.selection.id,JSON.stringify(snap1Vals),JSON.stringify(snap1Cov)])
    const splitSel=randomUUID(),splitAttempt=randomUUID(),workerProc=randomUUID()
    await admin.query(`INSERT INTO extraction_runtime.selection (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
      SELECT $1,"extractionId",ordinal+1,"schemaRevisionId","schemaHash","schemaTree",method,resolved,$2 FROM extraction_runtime.selection WHERE id=$3`,
      [splitSel,randomUUID().replace(/-/g,'')+'2'.repeat(32),init.selection.id])
    await admin.query(`INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId") VALUES ($1,$2,$3,2,$4)`,
      [splitAttempt,cid,splitSel,`wf-${splitAttempt}`])
    await admin.query(`UPDATE extraction_runtime.head SET "selectionId"=$1,"attemptId"=$2,fence=2,"snapshotVersion"=1,acknowledgement='QUEUED',intent='RUN',generation=2 WHERE id=$3`,
      [splitSel,splitAttempt,cid])
    const histCovManifest={plannerVersion:1,selectionId:splitSel,sourceGeneration,units:[],coverage:{snapshotId:snap1Id,reprocessValueIds:['split-a']}}
    await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
      VALUES ($1,$2,2,'historical-coverage',extraction_runtime.content_hash($3::jsonb),$3)`,[randomUUID(),cid,JSON.stringify(histCovManifest)])
    // Claim lease and bind effective provider + prefix plan through actual SQL routines!
    const claimed=(await admin.query(`SELECT extraction_runtime.claim($1,$2,$3) AS v`,[cid,splitAttempt,workerProc])).rows[0].v as {epoch:number}
    const providerFields={key:'instruct',model:'fake/fields',adapter:'instruct',adapterVersion:1,url:'http://fields.invalid/v1/chat/completions',timeout:60,maxTokens:8192}
    const providerReasoning={key:'instruct',model:'fake/reasoning',adapter:'instruct',adapterVersion:1,url:'http://reasoning.invalid/v1/chat/completions',timeout:60,maxTokens:8192}
    await admin.query(`SELECT extraction_runtime.resolve_selection($1,$2,$3,$4::jsonb)`,[
      cid,splitAttempt,claimed.epoch,JSON.stringify({
        models:{fields:providerFields,reasoning:providerReasoning},
        options:{strategy:'catalog',unified:{defaults:12,entry_version:13}},
        planner:1,protocols:{calls:1,source:'records'},
      }),
    ])
    const prefixManifest={
      plannerVersion:1,selectionId:splitSel,sourceGeneration,
      units:[{key:'u-b',ordinal:0,scope:splitScopeB},{key:'u-c',ordinal:1,scope:splitScopeC}],
      coverage:{primaryScopes:[splitScopeB,splitScopeC]},
    }
    const publishedPlan=(await admin.query(`SELECT extraction_runtime.publish_plan($1,$2,$3,$4,$5,$6::jsonb) AS v`,[
      cid,splitAttempt,claimed.epoch,randomUUID(),`unified-prefix:${splitAttempt}:2`,JSON.stringify(prefixManifest),
    ])).rows[0].v as {digest:string}
    const expectedSplit=[
      {ordinal:0,page:1,segment:'p1_s0',ranges:splitScopeA,recordId:ridA},
      {ordinal:1,page:1,segment:'p1_s0',ranges:splitScopeB,recordId:ridB,entryOrdinal:0},
      {ordinal:2,page:1,segment:'p1_s0',ranges:splitScopeC,recordId:ridC,entryOrdinal:1},
    ]
    // State 1: neither child saved, reading=[].
    const state1=await durable.read(cid)
    assert.equal(state1.recordsFinal,false)
    assert.deepEqual(state1.reading,[])
    assert.deepEqual(state1.records,expectedSplit)
    // State 2: `firstSaved` saved at its reconciled ordinal (B->1 or C->2) via real publish_snapshot, reading=[].
    const savedScope=firstSaved==='B'?splitScopeB:splitScopeC
    const savedRid=firstSaved==='B'?ridB:ridC
    const savedOrd=firstSaved==='B'?1:2
    const savedRow=makeVal({id:`split-${firstSaved.toLowerCase()}`,recordId:savedRid,selectionId:splitSel,path:['records',savedOrd,'name'],modelValue:firstSaved==='B'?'Hill':'Lake'})
    const savedCov={completedScopes:{
      ka:{scope:splitScopeA,scopes:[splitScopeA,savedScope],primary:splitScopeA},
      [`k${firstSaved.toLowerCase()}`]:{scope:savedScope,scopes:[savedScope,splitScopeA],primary:savedScope},
    }}
    await admin.query(`SELECT extraction_runtime.publish_snapshot($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,[
      cid,splitAttempt,claimed.epoch,randomUUID(),splitSel,JSON.stringify([savedRow]),JSON.stringify(savedCov),
    ])
    const state2=await durable.read(cid)
    assert.deepEqual(state2.reading,[])
    assert.deepEqual(state2.records,expectedSplit)
    // State 3: remaining sibling actively reading via REAL capture_unit + finalize_input + begin_call!
    const readingEntryOrd=firstSaved==='B'?1:0
    const readingUnitKey=firstSaved==='B'?'u-c':'u-b'
    const openCapId=randomUUID()
    await admin.query(`SELECT extraction_runtime.capture_unit($1,$2,$3,$4,$5,$6::jsonb)`,[
      cid,splitAttempt,claimed.epoch,openCapId,readingUnitKey,JSON.stringify({
        stage:'entry',scope:'p1',ordinal:readingEntryOrd,planDigest:publishedPlan.digest,role:'fields',
      }),
    ])
    await admin.query(`SELECT extraction_runtime.finalize_input($1,$2,$3,$4,$5::jsonb)`,[
      cid,splitAttempt,claimed.epoch,openCapId,JSON.stringify({
        provider:providerFields,composer:1,tokenizer:{kind:'fake'},budget:{counted:10,context:8192,reserve:128},
        examples:[],omissions:[],
        body:{stage:'entry',record:readingEntryOrd,system:'sys',user:'usr',schema:{type:'object'},max_tokens:128,max_whitespace:null,
          httpRequest:{model:providerFields.model,temperature:0,max_tokens:128,messages:[{role:'system',content:'sys'},{role:'user',content:'usr'}]}},
      }),
    ])
    await admin.query(`SELECT extraction_runtime.begin_call($1,$2,$3,$4)`,[cid,splitAttempt,claimed.epoch,openCapId])
    const state3=await durable.read(cid)
    assert.deepEqual(state3.reading,[readingEntryOrd])
    assert.deepEqual(state3.records,expectedSplit)
  }

  // Scenario 3 (R9-11 + R10-11 + R11-05): Dedicated completed historical native Catalog where ONLY
  // `extraction_runtime.effective` declares the native `gliformer` adapter (selection.method.models=null,
  // resolved.options has no models.fields), proving the effective-configuration lookup suppresses unsaved
  // 0-row unit B on completion while keeping both units visible while RUNNING, and retired
  // `native-empty-reconciled` placeholders never appear as phantom display records!
  {
    const histSettings={unified:{defaults:12,entry_version:12}}
    const {cid,init,recIdOfScope,makeVal,sourceGeneration}=await createCatalog(histSettings,null)
    const ridB=recIdOfScope(splitScopeB),ridC=recIdOfScope(splitScopeC)
    const scopeC2={ranges:splitScopeC,row:1}
    const ridC2=recIdOfScope(scopeC2)
    const effectiveConfig={
      models:{
        fields:{key:'default-fields',model:'knowledgator/gliformer-large-v1',adapter:'gliformer',adapterVersion:1,
          url:'http://gliformer.invalid/structure',timeout:60,maxTokens:0,
          nativeInfo:{protocol:1,model:'knowledgator/gliformer-large-v1',identity:{},max_input_tokens:4096}},
        reasoning:{key:'instruct',model:'fake/reasoning',adapter:'instruct',adapterVersion:1,
          url:'http://reasoning.invalid/v1/chat/completions',timeout:60,maxTokens:8192},
      },
      options:{strategy:'catalog',unified:{defaults:12,entry_version:12}},
      planner:1,protocols:{calls:1,source:'records'},
    }
    await admin.query(`INSERT INTO extraction_runtime.effective (id,configuration,digest)
      VALUES ($1,$2,extraction_runtime.content_hash($2::jsonb))`,[init.selection.id,JSON.stringify(effectiveConfig)])
    const immutablePlan={
      plannerVersion:1,selectionId:init.selection.id,sourceGeneration,
      units:[{key:'u-b',ordinal:0,scope:splitScopeB},{key:'u-c',ordinal:1,scope:splitScopeC}],
      coverage:{primaryScopes:[splitScopeB,splitScopeC]},
    }
    await admin.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
      VALUES ($1,$2,1,'unified-records',extraction_runtime.content_hash($3::jsonb),$3)`,
      [randomUUID(),cid,JSON.stringify(immutablePlan)])
    const nativeSnap=[
      makeVal({id:'native-c',recordId:ridC,selectionId:init.selection.id,path:['records',0,'name'],modelValue:'Lake-A'}),
      makeVal({id:'native-c2',recordId:ridC2,selectionId:init.selection.id,path:['records',1,'name'],modelValue:'Lake-B'}),
      makeVal({id:'native-b-retired',recordId:ridB,selectionId:init.selection.id,path:['records',2,'name'],modelValue:null,processing:'absent',lineage:['earlier-step','native-empty-reconciled']}),
    ]
    const nativeCov={completedScopes:{kc:{scope:splitScopeC,scopes:[splitScopeC,scopeC2],primary:splitScopeC}}}
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,1,$3,extraction_runtime.content_hash(jsonb_build_object('values',$4::jsonb,'coverage',$5::jsonb)),$4,$5)`,
      [randomUUID(),cid,init.selection.id,JSON.stringify(nativeSnap),JSON.stringify(nativeCov)])
    await admin.query(`UPDATE extraction_runtime.attempt SET outcome='COMPLETED' WHERE id=$1`,[init.attempt!.id])
    await admin.query(`UPDATE extraction_runtime.head SET "snapshotVersion"=1,acknowledgement='COMPLETED',intent='RUN' WHERE id=$1`,[cid])
    const nativeCompleted=await durable.read(cid)
    assert.equal(nativeCompleted.recordsFinal,true)
    assert.deepEqual(nativeCompleted.records,[
      {ordinal:0,page:1,segment:'p1_s0',ranges:splitScopeC,recordId:ridC},
      {ordinal:1,page:1,segment:'p1_s0',ranges:splitScopeC,recordId:ridC2},
    ])
    // R12-04: Retired `native-empty-reconciled` placeholders are excluded from result pages, counts, and corrections!
    const nativePage=await durable.page(cid)
    assert.equal(nativePage.total,2)
    const nativeSummary = await readDurableSummaries(runtime.orm, await readRuntimeHeads(runtime.orm, [cid]))
    assert.equal(nativeSummary.get(cid)?.missing, 0)
    const retiredHistory = await durable.valueHistory(history.projectContextId, d2.sourceDocumentId, cid, 'native-b-retired')
    assert.deepEqual(retiredHistory.readings, [])
    assert.deepEqual(nativePage.values.map(v=>v.id).sort(),['native-c','native-c2'])
    await assert.rejects(
      () => durable.saveCorrection(cid, 'native-b-retired', {expectedRevision:0,snapshotVersion:1,action:'EDITED',value:'Nope',evidence:[]}, async () => {}),
      /Choose a saved value/,
    )
    // While still RUNNING before completion, the immutable historical native plan lists both discovery units plus the emitted sibling row.
    await admin.query(`UPDATE extraction_runtime.attempt SET outcome=NULL WHERE id=$1`,[init.attempt!.id])
    await admin.query(`UPDATE extraction_runtime.head SET acknowledgement='RUNNING' WHERE id=$1`,[cid])
    assert.equal((await durable.read(cid)).records?.length,3)
  }
  await runtime.close()
})
