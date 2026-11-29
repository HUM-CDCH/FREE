import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client, Pool } from 'pg'
import { REFERENCE_ARTICLE } from './extraction-method.js'
import { CATALOG_TREE, migrate, provisionDatabase, seedResearchPins } from '../../db/src/postgres-fixture.js'
import { createDurableRepository, DurableNotFound, initializeDurableExtraction } from './durable-repository.js'

for (const strategy of ['CATALOG','ARTICLE'] as const) test(`${strategy} assessment publication, lease recovery, pinned page reads and deletion`, async t => {
  const target=await provisionDatabase(process.env.EXTRACTION_TEST_DATABASE_URL!,`free_test_review_assessment_${randomUUID().slice(0,8)}`)
  const db=new Client({connectionString:target.url}), pool=new Pool({connectionString:target.url})
  t.after(async()=>{await pool.end(); await db.end(); await target.drop()})
  await migrate(target.url)
  await db.connect()
  const pins=await seedResearchPins(db), document=pins.documents.d1, id=randomUUID()
  const catalog=strategy==='CATALOG'
  const schemaRevisionId=catalog?pins.revisions.catalog:pins.revisions.article
  const requestedSettings=catalog?{unified:{defaults:12}}:{article:REFERENCE_ARTICLE}
  const stage=catalog?'entry':'record'
  const tree={...CATALOG_TREE,schemaNodes:[...CATALOG_TREE.schemaNodes,{id:'counts',name:'counts',type:'array',itemType:'integer'}]}
  const {preprocessId}=(await db.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
  await db.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
    VALUES ($1,$2,$3,$4,$5,$6)`,[id,document.sourceDocumentId,document.sourceRepresentationRevisionId,schemaRevisionId,strategy,requestedSettings])
  await db.query('BEGIN')
  await initializeDurableExtraction(db as never,id,{projectContextId:pins.projectContextId,sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,
    schemaRevisionId,schemaTree:tree,strategy,preprocessId,requestedModels:null,requestedSettings})
  await db.query('COMMIT')
  const head=(await db.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const call=async(name:string,args:unknown[]) => (await db.query(`SELECT extraction_runtime.${name}(${args.map((_,i)=>`$${i+1}`).join(',')}) AS result`,args)).rows[0].result
  const {epoch,source}=await call('claim',[id,head.attemptId,randomUUID()])
  const auth=[id,head.attemptId,epoch]
  const model='nvidia/Qwen3.8-27B-NVFP4', captureId=randomUUID()
  const provider={key:'fields',model,adapter:'instruct',adapterVersion:1,url:'http://model.test/v1',timeout:60,maxTokens:100}
  await call('resolve_selection',[...auth,{models:{fields:provider,reasoning:provider},options:{},planner:1,
    protocols:{calls:1,source:catalog?'records':'document',reviewToken:{version:1,model,topLogprobs:5}}}])
  const plan=await call('publish_plan',[...auth,randomUUID(),stage,{plannerVersion:1,selectionId:head.selectionId,
    sourceGeneration:source.generation,units:[{key:'entry-1'}],coverage:{}}])
  await call('capture_unit',[...auth,captureId,'entry-1',{stage,scope:'entry',ordinal:0,planDigest:plan.digest,role:'fields'}])
  const request={provider,composer:1,tokenizer:{model},budget:{counted:10,context:512,reserve:100},examples:[],omissions:[],
    body:{stage,record:0,system:'read',user:'page',schema:{},max_tokens:100,max_whitespace:null,
      httpRequest:{model,messages:[{role:'user',content:'page'}],max_tokens:100,logprobs:true,top_logprobs:5}}}
  const wrong={...request,body:{...request.body,httpRequest:{...request.body.httpRequest,top_logprobs:6}}}
  await assert.rejects(call('finalize_input',[...auth,captureId,wrong]),/invalid captured chat request/)
  const input=await call('finalize_input',[...auth,captureId,request])
  await call('begin_call',[...auth,captureId])
  await call('commit_output',[...auth,captureId,input.digest,{parsed:{name:'Marie'}}])
  const staged=[{valueId:'name-node',path:['records',0,'name'],modelValue:'Marie',score:0.7,
    sources:[{captureId,inputDigest:input.digest}]}]
  const tokenStage=(signals:unknown=staged)=>call('stage_review_tokens',[...auth,finalId,JSON.stringify(signals)])
  const publish=(snapshot:string,values:unknown[],coverage:unknown)=>call('publish_snapshot',[id,head.attemptId,epoch,snapshot,head.selectionId,JSON.stringify(values),coverage])
  const values=tree.schemaNodes.map((node,i)=>({id:node.id,recordId:'one',fieldId:node.id,path:['records',0,node.name],
    selectionId:head.selectionId,schemaRevisionId,node,modelValue:i?[0,2]:'Marie',processing:'saved',grounding:'ungrounded',evidence:[],lineage:[]}))
  const finalId=randomUUID(), finalizedAttempt={attemptId:head.attemptId,generation:1,selectionId:head.selectionId,complete:true}
  const repository=createDurableRepository(pins.accountId,pool)
  // Studio's state read awaits an assessment only while the consumer is enabled and the current snapshot's job is open.
  const enabled=process.env.KEI_REVIEW_SIGNALS
  t.after(()=>{if(enabled===undefined)delete process.env.KEI_REVIEW_SIGNALS; else process.env.KEI_REVIEW_SIGNALS=enabled})
  process.env.KEI_REVIEW_SIGNALS='1'
  const awaited=async()=>(await repository.read(id)).assessmentAwaited
  assert.equal(await awaited(),false)
  const intermediate=randomUUID()
  await publish(intermediate,values,{})
  assert.equal(await awaited(),false)
  assert.equal(await call('claim_review_assessment',[randomUUID()]),null)
  await assert.rejects(call('stage_review_tokens',[...auth,intermediate,'[]']),/stage must precede publication/)
  // A pre-upgrade worker may already have published a complete or partial final without a token stage.
  // Replaying that same publication must never attach token inputs after the snapshot was visible.
  for (const complete of [false,true]) {
    await db.query('BEGIN')
    await publish(finalId,[],{finalizedAttempt:{...finalizedAttempt,complete}})
    assert.equal((await db.query('SELECT count(*)::int n FROM extraction_runtime."reviewJob"')).rows[0].n,complete?1:0)
    await db.query('SAVEPOINT invalid_origin')
    await assert.rejects(tokenStage([{...staged[0],sources:[{captureId:randomUUID(),inputDigest:input.digest}]}]),/invalid token assessment origin/)
    await db.query('ROLLBACK TO SAVEPOINT invalid_origin')
    assert.equal(await tokenStage(),true)
    assert.equal((await db.query('SELECT count(*)::int n FROM extraction_runtime."reviewTokenStage"')).rows[0].n,0)
    await publish(finalId,[],{finalizedAttempt:{...finalizedAttempt,complete}})
    await db.query('ROLLBACK')
  }
  await assert.rejects(call('stage_review_tokens',[id,head.attemptId,epoch+1,finalId,'[]']),/stale execution authorization/)
  await db.query('BEGIN')
  await tokenStage()
  await publish(finalId,[],{finalizedAttempt})
  assert.equal((await db.query('SELECT count(*)::int n FROM extraction_runtime."reviewJob"')).rows[0].n,1)
  await db.query('ROLLBACK')
  assert.equal(await call('claim_review_assessment',[randomUUID()]),null)
  await assert.rejects(tokenStage([{...staged[0],sources:[{captureId:randomUUID(),inputDigest:input.digest}]}]),/invalid token assessment origin/)
  await tokenStage()
  await tokenStage()
  await publish(finalId,[],{finalizedAttempt})
  await publish(finalId,[],{finalizedAttempt})
  assert.equal(await awaited(),true)
  // A disabled consumer still enqueues: nothing is awaited, and enabling it processes the backlog (claimed below).
  process.env.KEI_REVIEW_SIGNALS='0'
  assert.equal(await awaited(),false)
  process.env.KEI_REVIEW_SIGNALS='1'
  assert.equal(await tokenStage(),true)
  await assert.rejects(tokenStage([]),/stage must precede publication/)
  const pending=await repository.page(id,{limit:1})
  assert.equal(pending.assessmentVersion,0)
  assert.equal(pending.next?.assessmentVersion,0)
  const lease=randomUUID(), claimed={extractionId:id,snapshotVersion:2}
  const take=(lease:string)=>call('claim_review_assessment',[lease])
  assert.equal(await awaited(),true)
  assert.deepEqual(await take(lease),claimed)
  assert.equal(await awaited(),true)
  assert.deepEqual(await take(lease),claimed)
  assert.equal(await take(randomUUID()),null)
  const read=(lease:string)=>call('read_review_assessment',[id,2,lease])
  assert.equal((await read(lease)).strategy,strategy)
  assert.deepEqual((await read(lease)).source,{runId:source.runId,generation:source.generation})
  assert.equal((await read(lease)).values.length,2)
  assert.deepEqual((await read(lease)).tokenSignals,staged)
  assert.equal(await call('renew_review_assessment',[id,2,lease]),true)
  const done=(lease:string,rows:unknown)=>call('finish_review_assessment',[id,2,lease,JSON.stringify(rows)])
  assert.equal(await call('fail_review_assessment',[id,2,lease,true]),true)
  assert.equal(await awaited(),true)
  assert.equal(await take(randomUUID()),null)
  await db.query('UPDATE extraction_runtime."reviewJob" SET available=now()')
  const replacement=randomUUID()
  assert.deepEqual(await take(replacement),claimed)
  assert.equal(await read(lease),null)
  assert.equal(await done(lease,[]),false)
  assert.equal(await call('renew_review_assessment',[id,2,lease]),false)
  const scalars=[{valueId:values[0]!.id,path:values[0]!.path},...[0,1].map(i=>({valueId:'counts',path:[...values[1]!.path,i]}))]
  const judgments=scalars.flatMap(scalar=>[
    {...scalar,technique:'token',status:'unavailable',reason:'no_lineage',label:null,version:'1'},
    {...scalar,technique:'embedding',status:'ok',score:0.75,label:0,version:'1',inputDigest:'a'.repeat(64)},
  ])
  await assert.rejects(done(replacement,judgments.slice(1)),/incomplete/)
  await assert.rejects(done(replacement,[...judgments,judgments[0]]),/incomplete/)
  await assert.rejects(done(replacement,[...judgments.slice(0,-1),{...judgments.at(-1),path:['records',0,'counts','1']}]),/invalid scalar/)
  const supportModel={model:'example/checker',revision:'revision'}
  const support=scalars.map(scalar=>({...scalar,technique:'support',status:'ok',label:0,input:'b'.repeat(64),model:supportModel}))
  if (catalog) {
    await assert.rejects(done(replacement,[...judgments,...support.slice(1)]),/incomplete review assessment/)
    await assert.rejects(done(replacement,[...judgments,...support,{...support[0],input:'bad'}]),/invalid review judgment/)
  } else {
    await assert.rejects(done(replacement,[...judgments,...support]),/incomplete review assessment/)
  }
  const allJudgments=catalog?[...judgments,...support]:judgments
  assert.equal(await done(replacement,allJudgments),true)
  assert.equal(await done(replacement,allJudgments),true)
  assert.equal(await done(replacement,judgments),!catalog)
  assert.equal(await done(replacement,[]),false)
  const settled=await repository.read(id)
  assert.deepEqual([settled.assessmentVersion,settled.assessmentAwaited],[1,false])
  // A permanently failed job awaits nothing either (the dispatcher retires it after its eighth attempt).
  await db.query('UPDATE extraction_runtime."reviewJob" SET state=\'failed\' WHERE "snapshotId"=$1',[finalId])
  assert.equal(await awaited(),false)
  const old=await repository.page(id,pending.next!)
  assert.equal(old.assessmentVersion,0)
  assert.equal(old.values[0]?.check,undefined)
  const named=await repository.page(id,{snapshotVersion:2,assessmentVersion:1,valueId:'counts'})
  const check=named.values[0]?.check
  assert.equal(check?.protocol,2)
  assert.equal(check?.judgments.length,4)
  assert.deepEqual(check?.support,catalog?{protocol:1,model:supportModel,judgments:support.slice(1).map(
    ({valueId: _id,model: _model,technique: _technique,...judgment})=>judgment)}:undefined)
  assert.ok(check?.judgments.every(j=>j.technique==='token'||j.technique==='embedding'))
  assert.ok(check?.judgments.every(j=>!('inputDigest' in j)&&!('score' in j)))
  assert.deepEqual(named.values[0]?.modelValue,[0,2])
  const stored=(await db.query('SELECT values FROM extraction_runtime.snapshot WHERE id=$1',[finalId])).rows[0].values
  assert.ok(stored.every((v:Record<string,unknown>)=>!('check' in v)))
  await assert.rejects(repository.page(id,{snapshotVersion:1,assessmentVersion:1}),/published assessment/)
  await assert.rejects(createDurableRepository(randomUUID(),pool).page(id,{valueId:'counts',assessmentVersion:1}),DurableNotFound)
  await db.query('UPDATE extraction_runtime.head SET deleted=true,"leaseUntil"=NULL WHERE id=$1',[id])
  assert.equal(await read(replacement),null)
  assert.equal(await done(replacement,allJudgments),false)
  await assert.rejects(repository.page(id),DurableNotFound)
  const graph=await call('read_deleted_graph',[id,head.fence])
  assert.deepEqual(graph.reviewWorkflows.sort(),[lease,replacement].map(l=>`kei-review:${l}`).sort())
  await db.query('DELETE FROM extraction_runtime.head WHERE id=$1',[id])
  for(const table of ['reviewJob','reviewLease','reviewAssessment','reviewJudgment','reviewTokenStage'])
    assert.equal((await db.query(`SELECT count(*)::int n FROM extraction_runtime."${table}"`)).rows[0].n,0)
})

test('the eighth expired inference lease is terminal and concurrent dispatch moves to another Catalog', async t => {
  const target=await provisionDatabase(process.env.EXTRACTION_TEST_DATABASE_URL!,`free_test_review_crash_${randomUUID().slice(0,8)}`)
  const pool=new Pool({connectionString:target.url,max:3,lock_timeout:5000})
  t.after(async()=>{await pool.end(); await target.drop()})
  await migrate(target.url)

  // Each completed Catalog enqueues its own job through the production snapshot trigger.
  async function enqueue() {
    const extraction=randomUUID(), snapshot=randomUUID(), selection=randomUUID()
    await pool.query(`INSERT INTO extraction_runtime.head
      (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",intent,"controlVersion","pendingResume",acknowledgement,
       fence,"leaseEpoch",generation,"snapshotVersion",deleted)
      VALUES ($1,$2,$3,'{}','CATALOG',$4,'RUN',0,false,'COMPLETED',1,1,1,1,false)`,[extraction,randomUUID(),randomUUID(),selection])
    await pool.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,1,$3,$4,'[]',$5)`,[snapshot,extraction,selection,'a'.repeat(64),
      {finalizedAttempt:{attemptId:randomUUID(),generation:1,selectionId:selection,complete:true}}])
    return {extraction,snapshot}
  }

  const take=async(lease:string)=>(await pool.query('SELECT extraction_runtime.claim_review_assessment($1) AS job',[lease])).rows[0].job
  const broken=await enqueue(), leases:string[]=[], lastAttempt:boolean[]=[]
  for (let attempt=1;attempt<=8;attempt++) {
    const lease=randomUUID()
    leases.push(lease)
    assert.deepEqual(await take(lease),{extractionId:broken.extraction,snapshotVersion:1})
    // Identical dispatch receives the same lease without consuming another attempt.
    assert.deepEqual(await take(lease),{extractionId:broken.extraction,snapshotVersion:1})
    const read=(await pool.query('SELECT extraction_runtime.read_review_assessment($1,1,$2) AS job',[broken.extraction,lease])).rows[0].job
    lastAttempt.push(read.lastAttempt)
    await pool.query('UPDATE extraction_runtime."reviewJob" SET available=now()-interval \'1 hour\' WHERE "snapshotId"=$1',[broken.snapshot])
  }
  const healthy=await enqueue()
  // Hold the dispatch transaction open: the second connection still sees the old eligible rows,
  // but must skip both locked jobs. The first dispatch already moved on in that same transaction.
  const dispatcher=await pool.connect()
  try {
    await dispatcher.query('BEGIN')
    const first=await dispatcher.query('SELECT extraction_runtime.claim_review_assessment($1) AS job',[randomUUID()])
    assert.deepEqual(first.rows[0].job,{extractionId:healthy.extraction,snapshotVersion:1})
    assert.equal(await take(randomUUID()),null)
    await dispatcher.query('COMMIT')
  } catch (error) {
    await dispatcher.query('ROLLBACK')
    throw error
  } finally {
    dispatcher.release()
  }
  assert.equal(await take(randomUUID()),null)
  assert.deepEqual(lastAttempt,[false,false,false,false,false,false,false,true])
  const last=leases[7]!
  assert.equal(await take(last),null)
  assert.equal((await pool.query('SELECT extraction_runtime.renew_review_assessment($1,1,$2) AS renewed',[broken.extraction,last])).rows[0].renewed,false)
  const job=(await pool.query('SELECT state,attempts FROM extraction_runtime."reviewJob" WHERE "snapshotId"=$1',[broken.snapshot])).rows[0]
  assert.deepEqual(job,{state:'failed',attempts:8})
  await pool.query('UPDATE extraction_runtime.head SET deleted=true WHERE id=$1',[broken.extraction])
  const graph=(await pool.query('SELECT extraction_runtime.read_deleted_graph($1,1) AS graph',[broken.extraction])).rows[0].graph
  assert.deepEqual(graph.reviewWorkflows.sort(),leases.map(id=>`kei-review:${id}`).sort())
  await pool.query('DELETE FROM extraction_runtime.head WHERE id=$1',[broken.extraction])
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM extraction_runtime."reviewLease" WHERE "snapshotId"=$1',[broken.snapshot])).rows[0].n,0)
})
