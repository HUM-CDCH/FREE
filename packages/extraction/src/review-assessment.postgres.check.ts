import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client, Pool } from 'pg'
import { CATALOG_TREE, migrate, provisionDatabase, seedResearchPins } from '../../db/src/postgres-fixture.js'
import { createDurableRepository, DurableNotFound, initializeDurableExtraction } from './durable-repository.js'

test('assessment publication, lease recovery, pinned page reads and deletion', async t => {
  const target=await provisionDatabase(process.env.EXTRACTION_TEST_DATABASE_URL!,`free_test_review_assessment_${randomUUID().slice(0,8)}`)
  const db=new Client({connectionString:target.url}), pool=new Pool({connectionString:target.url})
  t.after(async()=>{await pool.end(); await db.end(); await target.drop()})
  await migrate(target.url)
  await db.connect()
  const pins=await seedResearchPins(db), document=pins.documents.d1, id=randomUUID()
  const schemaRevisionId=pins.revisions.catalog, requestedSettings={unified:{defaults:12}}
  const tree={...CATALOG_TREE,schemaNodes:[...CATALOG_TREE.schemaNodes,{id:'counts',name:'counts',type:'array',itemType:'integer'}]}
  const {preprocessId}=(await db.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
  await db.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
    VALUES ($1,$2,$3,$4,'CATALOG',$5)`,[id,document.sourceDocumentId,document.sourceRepresentationRevisionId,schemaRevisionId,requestedSettings])
  await db.query('BEGIN')
  await initializeDurableExtraction(db as never,id,{projectContextId:pins.projectContextId,sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,
    schemaRevisionId,schemaTree:tree,strategy:'CATALOG',preprocessId,requestedModels:null,requestedSettings})
  await db.query('COMMIT')
  const head=(await db.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const call=async(name:string,args:unknown[]) => (await db.query(`SELECT extraction_runtime.${name}(${args.map((_,i)=>`$${i+1}`).join(',')}) AS result`,args)).rows[0].result
  const {epoch,source}=await call('claim',[id,head.attemptId,randomUUID()])
  const auth=[id,head.attemptId,epoch]
  const model='nvidia/Qwen3.8-27B-NVFP4', captureId=randomUUID()
  const provider={key:'fields',model,adapter:'instruct',adapterVersion:1,url:'http://model.test/v1',timeout:60,maxTokens:100}
  await call('resolve_selection',[...auth,{models:{fields:provider,reasoning:provider},options:{},planner:1,
    protocols:{calls:1,source:'records',reviewToken:{version:1,model,topLogprobs:5}}}])
  const plan=await call('publish_plan',[...auth,randomUUID(),'entry',{plannerVersion:1,selectionId:head.selectionId,
    sourceGeneration:source.generation,units:[{key:'entry-1'}],coverage:{}}])
  await call('capture_unit',[...auth,captureId,'entry-1',{stage:'entry',scope:'entry',ordinal:0,planDigest:plan.digest,role:'fields'}])
  const request={provider,composer:1,tokenizer:{model},budget:{counted:10,context:512,reserve:100},examples:[],omissions:[],
    body:{stage:'entry',record:0,system:'read',user:'page',schema:{},max_tokens:100,max_whitespace:null,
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
  await publish(randomUUID(),values,{})
  assert.equal(await call('claim_review_assessment',[randomUUID()]),null)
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
  const pending=await repository.page(id,{limit:1})
  assert.equal(pending.assessmentVersion,0)
  assert.equal(pending.next?.assessmentVersion,0)
  const lease=randomUUID(), claimed={extractionId:id,snapshotVersion:2}
  const take=(lease:string)=>call('claim_review_assessment',[lease])
  assert.deepEqual(await take(lease),claimed)
  assert.deepEqual(await take(lease),claimed)
  assert.equal(await take(randomUUID()),null)
  const read=(lease:string)=>call('read_review_assessment',[id,2,lease])
  assert.equal((await read(lease)).strategy,'CATALOG')
  assert.equal((await read(lease)).values.length,2)
  assert.deepEqual((await read(lease)).tokenSignals,staged)
  assert.equal(await call('renew_review_assessment',[id,2,lease]),true)
  const done=(lease:string,rows:unknown)=>call('finish_review_assessment',[id,2,lease,JSON.stringify(rows)])
  assert.equal(await call('fail_review_assessment',[id,2,lease,true]),true)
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
  assert.equal(await done(replacement,judgments),true)
  assert.equal(await done(replacement,judgments),true)
  assert.equal(await done(replacement,[]),false)
  assert.equal((await repository.read(id)).assessmentVersion,1)
  const old=await repository.page(id,pending.next!)
  assert.equal(old.assessmentVersion,0)
  assert.equal(old.values[0]?.check,undefined)
  const named=await repository.page(id,{snapshotVersion:2,assessmentVersion:1,valueId:'counts'})
  const check=named.values[0]?.check
  assert.equal(check?.protocol,2)
  assert.equal(check?.judgments.length,4)
  assert.ok(check?.judgments.every(j=>!('inputDigest' in j)&&!('score' in j)))
  assert.deepEqual(named.values[0]?.modelValue,[0,2])
  const stored=(await db.query('SELECT values FROM extraction_runtime.snapshot WHERE id=$1',[finalId])).rows[0].values
  assert.ok(stored.every((v:Record<string,unknown>)=>!('check' in v)))
  await assert.rejects(repository.page(id,{snapshotVersion:1,assessmentVersion:1}),/published assessment/)
  await assert.rejects(createDurableRepository(randomUUID(),pool).page(id,{valueId:'counts',assessmentVersion:1}),DurableNotFound)
  await db.query('UPDATE extraction_runtime.head SET deleted=true,"leaseUntil"=NULL WHERE id=$1',[id])
  assert.equal(await read(replacement),null)
  assert.equal(await done(replacement,judgments),false)
  await assert.rejects(repository.page(id),DurableNotFound)
  const graph=await call('read_deleted_graph',[id,head.fence])
  assert.deepEqual(graph.reviewWorkflows.sort(),[lease,replacement].map(l=>`kei-review:${l}`).sort())
  await db.query('DELETE FROM extraction_runtime.head WHERE id=$1',[id])
  for(const table of ['reviewJob','reviewLease','reviewAssessment','reviewJudgment','reviewTokenStage'])
    assert.equal((await db.query(`SELECT count(*)::int n FROM extraction_runtime."${table}"`)).rows[0].n,0)
})
