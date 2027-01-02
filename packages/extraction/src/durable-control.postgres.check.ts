import assert from 'node:assert/strict'
import { randomBytes,randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client,Pool } from 'pg'
import { createDisposableRuntime } from 'db/postgres-test-helpers'
import { createResearcherProjectStore } from '../../db/src/project-store.js'
import { migrate,provisionDatabase,seedResearchPins,ARTICLE_TREE } from '../../db/src/postgres-fixture.js'
import { createGarbageReferences } from '../../db/src/garbage-references.js'
import { createDurableRepository,initializeDurableExtraction,DurableConflict,DurableNotFound,collectDeletedDurableGraphs,reconcileDurableAttempts,setFeedbackIncluded } from './durable-repository.js'
import { createResearcherExtractionPersistence } from './postgres-persistence.js'
import { REFERENCE_ARTICLE } from './extraction-method.js'
import { reviewedValue } from './value-disagreement.js'

test('boolean review requires decisions and finalizes without legacy grounding claims (#161)', async t => {
  const base = process.env.EXTRACTION_TEST_DATABASE_URL
  if (!base) throw new Error('Set EXTRACTION_TEST_DATABASE_URL to a guarded disposable target.')
  const target = await provisionDatabase(base, `free_test_boolean_review_${randomBytes(5).toString('hex')}`)
  const admin = new Client({connectionString: target.url}), source = new Pool({connectionString: target.url, max: 4})
  t.after(async () => { await source.end(); await admin.end(); await target.drop() })
  await migrate(target.url); await admin.connect()
  const fixture = await seedResearchPins(admin), document = fixture.documents.d1
  const representation = (await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1', [document.sourceRepresentationRevisionId])).rows[0]
  const repository = createDurableRepository(fixture.accountId, source)
  const nodes = [
    {id: 'yes', name: 'leather_material', type: 'boolean' as const},
    {id: 'no', name: 'painted', type: 'boolean' as const},
    {id: 'details', name: 'details', type: 'object' as const, children: [
      {id: 'present', name: 'present', type: 'boolean' as const}, {id: 'absent', name: 'absent', type: 'boolean' as const}]},
    {id: 'flags', name: 'flags', type: 'array' as const, itemType: 'boolean' as const},
    {id: 'unknown', name: 'unknown', type: 'boolean' as const},
  ]
  const tree = {recordDescription: 'One source record', schemaNodes: nodes}
  for (const [index, strategy] of (['ARTICLE', 'CATALOG'] as const).entries()) await t.test(strategy, async () => {
    const id = randomUUID(), schemaRevisionId = randomUUID(), settings = strategy === 'ARTICLE' ? {article: REFERENCE_ARTICLE} : {unified: {defaults: 12}}
    await admin.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
      SELECT $1,"extractionSchemaId",$2,'RESEARCHER_EDIT',$3,$4 FROM public."schemaRevision" WHERE id=$5`,
      [schemaRevisionId, 2 + index, tree, strategy === 'ARTICLE' ? 'document' : 'records', fixture.revisions.article])
    await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
      VALUES ($1,$2,$3,$4,$5,$6)`, [id, document.sourceDocumentId, document.sourceRepresentationRevisionId, schemaRevisionId, strategy, settings])
    await admin.query('BEGIN')
    try {
      await initializeDurableExtraction(admin as never, id, {projectContextId: fixture.projectContextId,
        sourceRepresentationRevisionId: document.sourceRepresentationRevisionId, schemaRevisionId, schemaTree: tree,
        strategy, preprocessId: representation.preprocessId, requestedModels: null, requestedSettings: settings})
      await admin.query('COMMIT')
    } catch (error) { await admin.query('ROLLBACK'); throw error }
    const head = (await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1', [id])).rows[0]
    // Article and generic Catalog omit boolean grounding claims. Their durable producer still saves each whole
    // typed value, explicitly ungrounded; null is the only absent boolean. Nested booleans share one decision.
    const modelValues = [true, false, {present: true, absent: false}, [true, false], null]
    const values = nodes.map((node, number) => ({id: node.id, recordId: 'record', fieldId: node.id,
      path: ['records', 0, node.name], selectionId: head.selectionId, schemaRevisionId, node, modelValue: modelValues[number],
      evidence: [], grounding: 'ungrounded', processing: modelValues[number] === null ? 'absent' : 'saved', lineage: []}))
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,1,$3,$4,$5,$6)`, [randomUUID(), id, head.selectionId, 'a'.repeat(64), JSON.stringify(values),
      {diagnostics: {evidence: [], ungrounded: []}, processingComplete: true}])
    await admin.query(`UPDATE extraction_runtime.head SET "snapshotVersion"=1,acknowledgement='COMPLETED' WHERE id=$1`, [id])
    const initial = await repository.page(id)
    assert.deepEqual(initial.values.map(value => value.modelValue), modelValues)
    assert.ok(initial.values.every(value => value.grounding === 'ungrounded' && value.links.length === 0))
    assert.deepEqual(initial.reviewCounts, {required: 4, toCheck: 4, approved: 0, edited: 0, rejected: 0})
    await assert.rejects(repository.finalize(id, {snapshotVersion: 1, feedbackVersion: initial.feedbackVersion}), /Review each saved value/)
    const correction = {snapshotVersion: 1, expectedRevision: 0, action: 'EDITED', included: true, evidence: []}
    for (const [valueId, invalid] of [['no', 'true'], ['details', {present: 'true', absent: false}], ['flags', ['true', false]]] as const)
      await assert.rejects(repository.saveCorrection(id, valueId, {...correction, value: invalid}, async () => {}), /does not fit its producing field/)
    await repository.saveCorrection(id, 'no', {...correction, action: 'APPROVED', value: false}, async () => {})
    await repository.saveCorrection(id, 'details', {...correction, action: 'REJECTED'}, async () => {})
    await repository.saveCorrection(id, 'flags', {...correction, value: [false, true]}, async () => {})
    const remaining = await repository.page(id)
    assert.equal(remaining.reviewCounts.toCheck, 1)
    await assert.rejects(repository.finalize(id, {snapshotVersion: 1, feedbackVersion: remaining.feedbackVersion}), /Review each saved value/)
    await repository.saveCorrection(id, 'yes', {...correction, value: false}, async () => {})
    // A value the model found nothing for is filled in by an edit, never approved or rejected, and stays out of the
    // review counts and finalization.
    for (const action of ['APPROVED', 'REJECTED'] as const)
      await assert.rejects(repository.saveCorrection(id, 'unknown', {...correction, action}, async () => {}), /no value here to approve or reject/)
    await assert.rejects(repository.saveCorrection(id, 'unknown', {...correction, value: null}, async () => {}), /Enter a value|does not fit/)
    await repository.saveCorrection(id, 'unknown', {...correction, value: true}, async () => {})
    const reviewed = await repository.page(id)
    assert.equal(reviewed.values.find(value => value.id === 'unknown')?.correction.decision.value, true)
    assert.deepEqual(reviewed.reviewCounts, {required: 4, toCheck: 0, approved: 1, edited: 2, rejected: 1})
    assert.equal(reviewed.values.find(value => value.id === 'yes')?.correction.decision.value, false)
    assert.equal(reviewed.values.find(value => value.id === 'no')?.correction.decision.value, false)
    assert.deepEqual(reviewed.values.find(value => value.id === 'flags')?.correction.decision.value, [false, true])
    assert.equal(reviewed.finalization, null)
    const cut = {snapshotVersion: 1, feedbackVersion: reviewed.feedbackVersion}
    await repository.finalize(id, cut)
    const finalized = await repository.page(id)
    assert.equal(finalized.finalization?.snapshotVersion, cut.snapshotVersion)
    assert.equal(finalized.finalization?.feedbackVersion, cut.feedbackVersion)
    assert.deepEqual({...finalized.review, createdAt: null}, {...finalized.finalization, createdAt: null, changed: false})
    // Another document's correction raises the Project's Decision Version: the later cut names no review of its own, and
    // this one still stands, unchanged. A changed decision here makes it changed.
    await admin.query('UPDATE extraction_runtime."feedbackHead" SET version=version+1 WHERE id=$1', [head.projectId])
    const later = await repository.page(id)
    assert.equal(later.finalization, null)
    assert.equal(later.review?.id, finalized.finalization?.id)
    assert.equal(later.review?.changed, false)
    await repository.saveCorrection(id, 'yes', {...correction, expectedRevision: 1, value: true}, async () => {})
    assert.equal((await repository.page(id)).review?.changed, true)
    // A changed boolean needs a new decision; its earlier explicit review remains attached to the earlier cut.
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,2,$3,$4,$5,'{}')`, [randomUUID(), id, head.selectionId, 'b'.repeat(64), JSON.stringify(values.map(value => value.id === 'no' ? {...value, modelValue: true} : value))])
    await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=2 WHERE id=$1', [id])
    const changed = await repository.page(id)
    assert.equal(changed.reviewCounts.toCheck, 1)
    assert.equal(changed.values.find(value => value.id === 'no')?.correction, null)
    assert.equal(changed.finalization, null)
    await assert.rejects(repository.finalize(id, {snapshotVersion: 2, feedbackVersion: reviewed.feedbackVersion}), /Review each saved value/)
    assert.deepEqual((await repository.page(id, cut)).finalization, finalized.finalization)
  })
})

test('cell decisions persist at their named cut and aggregate only after each populated cell is approved', async t => {
  const base = process.env.EXTRACTION_TEST_DATABASE_URL!
  const target = await provisionDatabase(base, `free_test_cell_review_${randomBytes(5).toString('hex')}`)
  const admin = new Client({connectionString: target.url}), source = new Pool({connectionString: target.url, max: 4})
  t.after(async () => { await source.end(); await admin.end(); await target.drop() })
  await migrate(target.url); await admin.connect()
  const fixture = await seedResearchPins(admin), document=fixture.documents.d1
  const preprocessId = (await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',
    [document.sourceRepresentationRevisionId])).rows[0].preprocessId
  const id = randomUUID(), schemaRevisionId = fixture.revisions.article
  const requestedSettings = {article: REFERENCE_ARTICLE}
  await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
    VALUES ($1,$2,$3,$4,'ARTICLE',$5)`, [id,document.sourceDocumentId,document.sourceRepresentationRevisionId,schemaRevisionId,requestedSettings])
  await admin.query('BEGIN')
  try {
    await initializeDurableExtraction(admin as never,id,{projectContextId:fixture.projectContextId,
      sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,schemaRevisionId,schemaTree:ARTICLE_TREE,
      strategy:'ARTICLE',preprocessId,requestedModels:null,requestedSettings})
    await admin.query('COMMIT')
  } catch (error) { await admin.query('ROLLBACK'); throw error }
  const {selectionId} = (await admin.query('SELECT "selectionId" FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const node = {id:'table',name:'table',type:'array',children:[
    {id:'count',name:'count',type:'integer'}, {id:'seen',name:'seen',type:'boolean'},
  ]}
  const path = ['records',0,'table'], valueId = 'table'
  const value = {id:valueId,recordId:'record',fieldId:'table',path,selectionId,schemaRevisionId,node,
    modelValue:[{count:0,seen:false},{count:1,seen:null}],evidence:[{anchorId:'a_p1_s1',occurrenceIds:[],
      producer:{path:[...path,0,'seen'],segment:'p1_s1',page:1,bbox_pt:null,verbatim:true,linked_by:'lexical'}}],
    grounding:'ungrounded',processing:'saved',lineage:[]}
  for (const version of [1,2]) {
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,$3,$4,$5,$6,'{}')`, [randomUUID(),id,version,selectionId,'a'.repeat(64),JSON.stringify([value])])
  }
  await admin.query(`UPDATE extraction_runtime.head SET "snapshotVersion"=2,acknowledgement='COMPLETED' WHERE id=$1`,[id])
  const owner = createDurableRepository(fixture.accountId,source)
  const other = createDurableRepository(randomUUID(),source)
  const secondView = createDurableRepository(fixture.accountId,source)
  const firstPath = [...path,0,'count'], secondPath = [...path,0,'seen'], thirdPath = [...path,1,'count']
  const approval = {snapshotVersion:1,expectedRevision:0,path:firstPath,approved:true}
  await assert.rejects(other.saveCellApproval(id,valueId,approval),DurableNotFound)
  await assert.rejects(other.page(id),DurableNotFound)
  await assert.rejects(owner.saveCellApproval(id,valueId,{...approval,path:[...path,1,'seen']}),/populated original table cell/)
  await assert.rejects(owner.saveCorrection(id,valueId,{snapshotVersion:1,expectedRevision:0,action:'APPROVED',approvedCells:[firstPath]},async()=>{}))
  const first = await owner.saveCellApproval(id,valueId,approval)
  const partial = await secondView.page(id,{snapshotVersion:1})
  assert.deepEqual(first,{id:first.id,extractionId:id,valueId,snapshotVersion:1,baseRevision:0,revision:1,baseFeedbackVersion:0,
    feedbackVersion:1,included:false,cells:[{path:firstPath,state:'approved'}],action:'PENDING',tableCounts:{eligible:3,approved:1,edited:0},review:null})
  assert.deepEqual(partial.values[0]?.approvedCells,[firstPath])
  assert.equal(partial.reviewCounts.toCheck,1)
  assert.equal((await secondView.page(id,{snapshotVersion:1,feedbackVersion:0})).values[0]?.approvedCells,undefined)
  const differentSnapshot = await secondView.page(id)
  assert.equal(differentSnapshot.values[0]?.approvedCells,undefined)
  assert.equal(differentSnapshot.values[0]?.reviewRevision,first.revision)
  await assert.rejects(owner.finalize(id,{snapshotVersion:1,feedbackVersion:first.feedbackVersion}),/Review each saved value/)

  const secondApproval = {...approval,path:secondPath,expectedRevision:first.revision}
  const thirdApproval = {...secondApproval,path:thirdPath}
  const raced = await Promise.allSettled([owner.saveCellApproval(id,valueId,secondApproval),secondView.saveCellApproval(id,valueId,thirdApproval)])
  const rejected = raced.find(result=>result.status==='rejected')
  assert.ok(rejected?.reason instanceof DurableConflict)
  const remaining = raced[0]?.status==='fulfilled' ? thirdApproval : secondApproval
  const last = await owner.saveCellApproval(id,valueId,{...remaining,expectedRevision:first.revision+1})
  const completedCut = {snapshotVersion:1,feedbackVersion:last.feedbackVersion}
  const complete = await secondView.page(id,completedCut)
  assert.deepEqual(complete.values[0]?.approvedCells,[firstPath,secondPath,thirdPath])
  assert.equal(complete.reviewCounts.approved,1)
  assert.equal(complete.finalization,null)
  assert.equal((await secondView.read(id)).latestFinalization,null)
  await assert.rejects(owner.finalize(id,{snapshotVersion:2,feedbackVersion:last.feedbackVersion}),/Review each saved value/)
  await owner.finalize(id,completedCut)
  // After finalizing snapshot 1, read() still checks head.snapshotVersion (2) until head moves or snapshot 2 is finalized.
  assert.equal((await secondView.read(id)).latestFinalization,null)

  const undone = await owner.saveCellApproval(id,valueId,{...approval,expectedRevision:last.revision,approved:false})
  const live = await secondView.page(id,{snapshotVersion:1})
  assert.deepEqual(live.values[0]?.approvedCells,[secondPath,thirdPath])
  assert.equal(live.reviewCounts.toCheck,1)
  assert.deepEqual(undone.review,live.review)
  assert.deepEqual(undone.cells,[{path:firstPath,state:'pending'}])
  assert.ok((await secondView.page(id,completedCut)).finalization)
  assert.deepEqual((await secondView.page(id,completedCut)).values[0]?.approvedCells,[firstPath,secondPath,thirdPath])

  // Several cells in one correction: each must be a populated original cell changing state; all of them completes the value.
  const bulk = {snapshotVersion:1,approved:true}
  await assert.rejects(owner.saveCellApproval(id,valueId,{...bulk,expectedRevision:undone.revision,paths:[firstPath,[...path,1,'seen']]}),/populated original table cell/)
  await assert.rejects(owner.saveCellApproval(id,valueId,{...bulk,expectedRevision:undone.revision,paths:[firstPath,secondPath]}),/already approved/)
  const cleared = await owner.saveCellApproval(id,valueId,{...bulk,expectedRevision:undone.revision,paths:[secondPath,thirdPath],approved:false})
  assert.deepEqual((await secondView.page(id,{snapshotVersion:1})).values[0]?.approvedCells ?? [],[])
  const all = await owner.saveCellApproval(id,valueId,{...bulk,expectedRevision:cleared.revision,paths:[thirdPath,firstPath,secondPath]})
  assert.equal(all.revision,cleared.revision+1)
  const allCut = await secondView.page(id,{snapshotVersion:1})
  assert.deepEqual(allCut.values[0]?.approvedCells,[firstPath,secondPath,thirdPath])
  assert.equal(allCut.reviewCounts.approved,1)
  const restored = await owner.saveCellApproval(id,valueId,{...bulk,expectedRevision:all.revision,paths:[firstPath],approved:false})

  // One cell edited rather than approved: the reviewed table carries it, the other cells keep their approvals, it
  // completes the value as an approval does, and its undo clears it. Like approvals, it belongs to its snapshot.
  const cellEdit = {snapshotVersion:1,expectedRevision:restored.revision,path:firstPath}
  await assert.rejects(owner.saveCellApproval(id,valueId,{...cellEdit,value:'seven'}),/does not fit its producing field/)
  await assert.rejects(owner.saveCellApproval(id,valueId,{...cellEdit,value:0}),/differs from the extracted one/)
  await assert.rejects(owner.saveCellApproval(id,valueId,{...cellEdit,path:secondPath,value:true}),/approval before editing/)
  const editedCell = await owner.saveCellApproval(id,valueId,{...cellEdit,value:7})
  const editedCut = await secondView.page(id,{snapshotVersion:1})
  assert.deepEqual(editedCut.values[0]?.editedCells,[{path:firstPath,value:7}])
  assert.deepEqual(editedCut.values[0]?.approvedCells,[secondPath,thirdPath])
  assert.deepEqual(reviewedValue(editedCut.values[0]!),[{count:7,seen:false},{count:1,seen:null}])
  assert.equal(editedCut.reviewCounts.approved,1)
  assert.deepEqual(editedCell.cells,[{path:firstPath,state:'edited',value:7}])
  assert.deepEqual(editedCell.tableCounts,{eligible:3,approved:2,edited:1})
  assert.equal(editedCell.action,'APPROVED')
  assert.deepEqual(editedCut.values[0]!.links,partial.values[0]!.links)
  assert.deepEqual(editedCut.values[0]!.links[0]?.resultPath,secondPath)
  assert.equal((await secondView.page(id)).values[0]?.editedCells,undefined)
  await assert.rejects(owner.saveCellApproval(id,valueId,{...approval,expectedRevision:editedCell.revision}),/edit before approving/)
  const reEdited = await owner.saveCellApproval(id,valueId,{...cellEdit,expectedRevision:editedCell.revision,value:8})
  assert.deepEqual((await secondView.page(id,{snapshotVersion:1})).values[0]?.editedCells,[{path:firstPath,value:8}])
  const unedited = await owner.saveCellApproval(id,valueId,{...approval,expectedRevision:reEdited.revision,approved:false})
  const uneditedCut = await secondView.page(id,{snapshotVersion:1})
  assert.equal(uneditedCut.values[0]?.editedCells,undefined)
  assert.equal(uneditedCut.reviewCounts.toCheck,1)

  const whole = await owner.saveCorrection(id,valueId,{snapshotVersion:2,expectedRevision:unedited.revision,action:'APPROVED'},async()=>{})
  const legacy = await secondView.page(id)
  assert.equal(legacy.reviewCounts.approved,1)
  assert.equal(legacy.values[0]?.approvedCells,undefined)
  assert.deepEqual((await secondView.page(id,{snapshotVersion:1})).values[0]?.approvedCells,[secondPath,thirdPath])
  const explicit = await owner.saveCellApproval(id,valueId,{...approval,snapshotVersion:2,expectedRevision:whole.revision})
  await owner.saveCellApproval(id,valueId,{...approval,snapshotVersion:2,expectedRevision:explicit.revision,approved:false})
  assert.equal((await secondView.page(id)).reviewCounts.approved,1)
  const edited = await owner.saveCorrection(id,valueId,{snapshotVersion:2,expectedRevision:explicit.revision+1,action:'EDITED',
    value:[{count:2,seen:true}]},async()=>{})
  await assert.rejects(owner.saveCellApproval(id,valueId,{...approval,snapshotVersion:2,expectedRevision:edited.revision}),/Undo the whole-value decision/)
  await assert.rejects(owner.saveCellApproval(id,valueId,{snapshotVersion:2,expectedRevision:edited.revision,paths:[firstPath,secondPath],approved:true}),/Undo the whole-value decision/)
  assert.equal((await secondView.page(id)).values[0]?.approvedCells,undefined)
  await owner.finalize(id,{snapshotVersion:2,feedbackVersion:edited.feedbackVersion})
  const afterFinalize = await secondView.read(id)
  assert.ok(afterFinalize.latestFinalization?.id)
  assert.equal(afterFinalize.latestFinalization?.feedbackVersion,edited.feedbackVersion)

  await t.test('a single edit stays bounded with 99 and 4999 other approvals, even across a concurrent decision on another value',async t=> {
    const bytes=(body:unknown)=>Buffer.byteLength(JSON.stringify(body))
    const sizes:{request:number;response:number}[]=[]
    for(const [index,rows] of [100,5000].entries()) {
      const snapshotVersion=index+3, tableId='payload-'+index, otherId='neighbor-'+index
      const modelValue=Array.from({length:rows},(_,i)=>({count:i,seen:null}))
      const table={...value,id:tableId,evidence:[],modelValue},otherTable={...table,id:otherId,modelValue:modelValue.slice(0,1)}
      await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
        VALUES ($1,$2,$3,$4,$5,$6,'{}')`,[randomUUID(),id,snapshotVersion,selectionId,'b'.repeat(64),JSON.stringify([table,otherTable])])
      await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=$2 WHERE id=$1',[id,snapshotVersion])
      const paths=modelValue.slice(1).map((_,i)=>[...path,i+1,'count'])
      const prepared=await owner.saveCellApproval(id,tableId,{snapshotVersion,expectedRevision:0,paths,approved:true})
      const change={snapshotVersion,expectedRevision:prepared.revision,path:firstPath,value:7}
      const [saved,neighbor]=await Promise.all([owner.saveCellApproval(id,tableId,change),
        secondView.saveCellApproval(id,otherId,{snapshotVersion,expectedRevision:0,path:firstPath,approved:true})])
      const [earlier,later]=[saved,neighbor].sort((a,b)=>a.feedbackVersion-b.feedbackVersion)
      assert.equal(earlier!.baseFeedbackVersion,prepared.feedbackVersion)
      assert.equal(later!.baseFeedbackVersion,earlier!.feedbackVersion)
      assert.equal(later!.feedbackVersion,earlier!.feedbackVersion+1)
      assert.deepEqual(saved.cells,[{path:firstPath,state:'edited',value:7}])
      assert.deepEqual(saved.tableCounts,{eligible:rows,approved:rows-1,edited:1})
      const valueRead=await owner.page(id,{snapshotVersion,feedbackVersion:saved.feedbackVersion,valueId:tableId})
      assert.equal(valueRead.values[0]!.approvedCells!.length,rows-1)
      assert.deepEqual(valueRead.values[0]!.editedCells,[{path:firstPath,value:7}])
      const size={request:bytes(change),response:bytes(saved)}
      t.diagnostic(`${rows} rows: request ${size.request} B, receipt ${size.response} B, former single-value reload ${bytes(valueRead)} B`)
      sizes.push(size)
    }
    assert.equal(sizes[0]!.request,sizes[1]!.request)
    assert.ok(sizes[1]!.response<600 && Math.abs(sizes[1]!.response-sizes[0]!.response)<16)
  })
})

test('feedback reports the guidance the runtime captures after a schema change and a cell approval', async t => {
  const base = process.env.EXTRACTION_TEST_DATABASE_URL!
  const target = await provisionDatabase(base, `free_test_cell_feedback_${randomBytes(5).toString('hex')}`)
  const admin = new Client({connectionString: target.url}), source = new Pool({connectionString: target.url, max: 4})
  t.after(async () => { await source.end(); await admin.end(); await target.drop() })
  await migrate(target.url); await admin.connect()
  const fixture = await seedResearchPins(admin), document=fixture.documents.d1
  const preprocessId = (await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',
    [document.sourceRepresentationRevisionId])).rows[0].preprocessId
  const id = randomUUID(), schemaRevisionId = fixture.revisions.article
  const requestedSettings = {article: REFERENCE_ARTICLE}
  await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
    VALUES ($1,$2,$3,$4,'ARTICLE',$5)`, [id,document.sourceDocumentId,document.sourceRepresentationRevisionId,schemaRevisionId,requestedSettings])
  await admin.query('BEGIN')
  try {
    await initializeDurableExtraction(admin as never,id,{projectContextId:fixture.projectContextId,
      sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,schemaRevisionId,schemaTree:ARTICLE_TREE,
      strategy:'ARTICLE',preprocessId,requestedModels:null,requestedSettings})
    await admin.query('COMMIT')
  } catch (error) { await admin.query('ROLLBACK'); throw error }
  const head = (await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  // The same value read under two meanings of its field: the edit of the first no longer fits the second.
  const table = (count: string) => ({id:'table',name:'table',type:'array',children:[{id:'count',name:'count',type:count}]})
  const path = ['records',0,'table'], valueId = 'table'
  const value = {id:valueId,recordId:'record',fieldId:'table',path,selectionId:head.selectionId,schemaRevisionId,node:table('integer'),
    modelValue:[{count:1}],evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}
  for (const [version,saved] of [[1,value],[2,{...value,node:table('number'),modelValue:[{count:1.5}]}]] as const) {
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
      VALUES ($1,$2,$3,$4,$5,$6,'{}')`, [randomUUID(),id,version,head.selectionId,'a'.repeat(64),JSON.stringify([saved])])
  }
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=2 WHERE id=$1',[id])
  const invoke = async (name: string, args: unknown[]) =>
    (await admin.query(`SELECT extraction_runtime.${name}(${args.map((_,index)=>'$'+(index+1)).join(',')}) AS v`,args)).rows[0].v
  const {epoch} = await invoke('claim',[id,head.attemptId,randomUUID()])
  const units = ['edited','cell-approved','included-again']
  const plan = await invoke('publish_plan',[id,head.attemptId,epoch,randomUUID(),'record',{plannerVersion:1,selectionId:head.selectionId,
    sourceGeneration:head.sourcePin.generation,units:units.map(key=>({key})),coverage:{}}])
  const owner = createDurableRepository(fixture.accountId,source)
  // What the runtime gives the next admitted call, beside what feedback says is active and included.
  const guidance = async (unit: string) => {
    const capture = await invoke('capture_unit',[id,head.attemptId,epoch,randomUUID(),unit,
      {stage:'record',scope:'source-anchor',ordinal:units.indexOf(unit),planDigest:plan.digest,role:'fields'}])
    const listed = await owner.feedback(fixture.projectContextId)
    assert.deepEqual(listed.filter(row=>row.active&&row.included).map(row=>row.id),capture.candidates.map((row:{id:string})=>row.id))
    return {listed,captured:capture.candidates.map((row:{id:string})=>row.id) as string[]}
  }
  const edit = await owner.saveCorrection(id,valueId,{snapshotVersion:1,expectedRevision:0,action:'EDITED',value:[{count:2}],
    included:true,evidence:[]},async()=>{})
  assert.deepEqual((await guidance('edited')).captured,[edit.id])

  const cell = await owner.saveCellApproval(id,valueId,{snapshotVersion:2,expectedRevision:edit.revision,path:[...path,0,'count'],approved:true})
  const superseded = await guidance('cell-approved')
  assert.deepEqual(superseded.captured,[])
  // The cell approval is no correction to list; the edit it superseded names the revision a write must now name.
  assert.deepEqual(superseded.listed.map(row=>[row.id,row.active,row.included,row.reviewRevision]),[[edit.id,false,true,cell.revision]])

  await assert.rejects(setFeedbackIncluded(fixture.accountId,fixture.projectContextId,{id:edit.id,expectedRevision:edit.revision,included:true},source),DurableConflict)
  const again = await setFeedbackIncluded(fixture.accountId,fixture.projectContextId,{id:edit.id,expectedRevision:cell.revision,included:true},source)
  const restored = await guidance('included-again')
  assert.deepEqual(restored.captured,[again.id])
  assert.deepEqual(restored.listed.map(row=>[row.id,row.active,row.reviewRevision]),[[again.id,true,again.revision],[edit.id,false,again.revision]])
})

test('native pilot finalization drives batch progress and unlocks only its producing schema',async t=> {
  const base=process.env.EXTRACTION_TEST_DATABASE_URL
  if(!base)throw new Error('Set EXTRACTION_TEST_DATABASE_URL to a guarded disposable target.')
  const target=await provisionDatabase(base,`free_test_native_pilot_${randomBytes(5).toString('hex')}`)
  const admin=new Client({connectionString:target.url}),source=new Pool({connectionString:target.url,max:4})
  t.after(async()=>{await source.end();await admin.end();await target.drop()})
  await migrate(target.url);await admin.connect()
  const fixture=await seedResearchPins(admin),batchId=randomUUID(),ids:string[]=[]
  await admin.query('INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,\'ARTICLE\',$4)',
    [batchId,fixture.projectContextId,fixture.revisions.article,{article: REFERENCE_ARTICLE}])
  for(const document of [fixture.documents.d1,fixture.documents.d2]) {
    const id=randomUUID();ids.push(id)
    const representation=(await admin.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
    await admin.query('INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings","batchExtractionId") VALUES ($1,$2,$3,$4,\'ARTICLE\',$5,$6)',
      [id,document.sourceDocumentId,document.sourceRepresentationRevisionId,fixture.revisions.article,{article: REFERENCE_ARTICLE},batchId])
    await admin.query('BEGIN')
    try{await initializeDurableExtraction(admin as never,id,{projectContextId:fixture.projectContextId,sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,
      schemaRevisionId:fixture.revisions.article,schemaTree:ARTICLE_TREE,strategy:'ARTICLE', preprocessId:representation.preprocessId,
      requestedModels:null,requestedSettings:{article: REFERENCE_ARTICLE}});await admin.query('COMMIT')}catch(error){await admin.query('ROLLBACK');throw error}
    const head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
    const node=ARTICLE_TREE.schemaNodes[0]
    const value={id:'value',recordId:'record',fieldId:node.id,path:['records',0,node.name],selectionId:head.selectionId,
      schemaRevisionId:fixture.revisions.article,node,modelValue:'Saved native pilot',evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}
    await admin.query('INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,1,$3,$4,$5,\'{}\')',
      [randomUUID(),id,head.selectionId,'a'.repeat(64),JSON.stringify([value])])
    await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=1,acknowledgement=\'COMPLETED\' WHERE id=$1',[id])
  }
  const persistence=createResearcherExtractionPersistence(fixture.accountId,{enqueue:async()=>{},statuses:async()=>new Map()},{database:createDisposableRuntime(source)})
  const input={projectContextId:fixture.projectContextId,schemaRevisionId:fixture.revisions.article}
  assert.equal(await persistence.stabiliseSchemaRevision(input),'not-ready')
  const store = createResearcherProjectStore(fixture.accountId, createDisposableRuntime(source))
  const remaining = async (revision: string) => {
    const project = (await store.listProjectContexts()).find(row => row.projectContextId === fixture.projectContextId)!
    const status = project.templateSummaries!.find(item => item.summary.currentSchemaRevisionId === revision)!.summary
    return status.pendingExtractionSourceDocumentCount
  }
  const count = (await store.listProjectContexts()).find(row => row.projectContextId === fixture.projectContextId)!.sourceDocumentCount
  await admin.query(`UPDATE extraction_runtime.head SET acknowledgement='PAUSED', intent='PAUSE' WHERE id=$1`, [ids[0]])
  assert.equal(await remaining(fixture.revisions.article), count - 1)
  const repository=createDurableRepository(fixture.accountId,source)
  await repository.saveCorrection(ids[0],'value',{snapshotVersion:1,expectedRevision:0,action:'APPROVED',evidence:[]},async()=>{})
  await repository.finalize(ids[0],{snapshotVersion:1,feedbackVersion:1})
  const batch=await persistence.readBatch({projectContextId:fixture.projectContextId,batchExtractionId:batchId})
  assert.equal(batch?.members.filter(member=>member.currentReview).length,1)
  assert.equal(batch?.members.find(member=>member.extractionId===ids[0])?.currentReview?.schemaRevisionId,fixture.revisions.article)
  const reviewed = async () => (await persistence.readBatch({projectContextId:fixture.projectContextId,batchExtractionId:batchId}))
    ?.members.find(member=>member.extractionId===ids[0])?.currentReview
  await repository.saveCorrection(ids[1],'value',{snapshotVersion:1,expectedRevision:0,action:'APPROVED',evidence:[]},async()=>{})
  assert.equal((await reviewed())?.feedbackVersion,1)
  assert.equal(await remaining(fixture.revisions.article), count - 2)
  assert.equal((await store.listLatestExtractions(fixture.projectContextId))?.coveredSourceRevisions?.length, 2)
  await repository.saveCorrection(ids[0],'value',{snapshotVersion:1,expectedRevision:1,action:'EDITED',value:'Revised',evidence:[]},async()=>{})
  assert.equal(await reviewed(),null)
  assert.equal(await remaining(fixture.revisions.article), count - 1)
  assert.equal(await persistence.stabiliseSchemaRevision(input),'not-ready')
  await repository.finalize(ids[0],{snapshotVersion:1,feedbackVersion:3})
  assert.equal((await reviewed())?.feedbackVersion,3)
  assert.notEqual(await persistence.stabiliseSchemaRevision(input),'not-ready')
  const revised=randomUUID()
  await admin.query('INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope") SELECT $1,"extractionSchemaId",2,\'RESEARCHER_EDIT\',"schemaTree\",\'document\' FROM public."schemaRevision" WHERE id=$2',[revised,fixture.revisions.article])
  const state=await repository.read(ids[0])
  const method={models:null,settings:{article:REFERENCE_ARTICLE}}
  // A text reader's primary ranges cannot be interpreted as PDF record scopes, or vice versa.
  await assert.rejects(repository.saveSelection(ids[0],{expectedVersion:state.controlVersion,schemaRevisionId:revised,
    method:{models:null,settings:{reader:'vision-v1'}}}),/Changing the reader/)
  assert.equal((await repository.read(ids[0])).pendingSelection,null)
  await admin.query(`INSERT INTO extraction_runtime.effective (id,configuration,digest)
    SELECT "selectionId", '{"options":{"vision":true}}', $2 FROM extraction_runtime.head WHERE id=$1`,
    [ids[1], 'a'.repeat(64)])
  const vision=await repository.read(ids[1])
  await assert.rejects(repository.saveSelection(ids[1],{expectedVersion:vision.controlVersion,schemaRevisionId:revised,method}),
    /Changing the reader requires a fresh Extraction/)
  assert.equal((await repository.read(ids[1])).pendingSelection,null)
  await assert.rejects(repository.saveSelection(ids[0],{expectedVersion:state.controlVersion,schemaRevisionId:revised,
    method:{...method,settings:{article:{...REFERENCE_ARTICLE,identity_fields:['missing']}}}}),
    /The Extraction settings are invalid/)
  const selected=await repository.saveSelection(ids[0],{expectedVersion:state.controlVersion,schemaRevisionId:revised,method})
  const pending=(await repository.read(ids[0])).pendingSelection
  assert.equal(pending.schemaTree.recordScope,'document')
  assert.deepEqual(pending.method.settings.article,REFERENCE_ARTICLE)
  await repository.adoptSelection(ids[0],{expectedVersion:selected.controlVersion,selectionId:selected.selectionId,reprocessValueIds:[]})
  const updated = await persistence.readBatch({projectContextId:fixture.projectContextId,batchExtractionId:batchId})
  assert.deepEqual(updated?.members.filter(member=>member.inputsRevised).map(member=>member.extractionId),[ids[0]])
  const retained = updated?.members.find(member => member.extractionId === ids[0])
  assert.equal(retained?.resultSchemaRevisionId, fixture.revisions.article)
  assert.equal(retained?.resultReviewed, true)
  await admin.query(`UPDATE extraction_runtime.attempt SET outcome='COMPLETED' WHERE "extractionId"=$1`, [ids[0]])
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
    VALUES ($1,$2,2,$3,$4,'[]','{}')`, [randomUUID(), ids[0], selected.selectionId, 'b'.repeat(64)])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=2 WHERE id=$1', [ids[0]])
  const republished = await persistence.readBatch({ projectContextId: fixture.projectContextId, batchExtractionId: batchId })
  const changed = republished?.members.find(member => member.extractionId === ids[0])
  assert.equal(changed?.resultSchemaRevisionId, revised)
  assert.equal(changed?.resultReviewed, false)
  const covered = (await store.listLatestExtractions(fixture.projectContextId))!.coveredSourceRevisions!
  assert.deepEqual(covered.filter(row => row.sourceDocumentId === fixture.documents.d1.sourceDocumentId)
    .map(row => row.schemaRevisionId), [fixture.revisions.article])
  assert.deepEqual(covered.find(row => row.sourceDocumentId === fixture.documents.d1.sourceDocumentId)?.earlierResult,
    { extractionId: ids[0], snapshotVersion: 1, reviewed: true })
  assert.equal(await remaining(revised), count)
  // A later revision of an approved schema needs no pilot of its own to be approved.
  assert.notEqual(await persistence.stabiliseSchemaRevision({...input,schemaRevisionId:revised}),'not-ready')
})

test('durable controls, concurrent corrections, fixed pages and deletion retain one owned Extraction',async t=> {
  const base=process.env.EXTRACTION_TEST_DATABASE_URL
  if(!base)throw new Error('Set EXTRACTION_TEST_DATABASE_URL to an explicit disposable free_test_* target.')
  const target=await provisionDatabase(base,`free_test_durable_controls_${randomBytes(5).toString('hex')}`)
  const admin=new Client({connectionString:target.url}),source=new Pool({connectionString:target.url,max:4})
  t.after(async()=>{await source.end();await admin.end();await target.drop()})
  await migrate(target.url);await admin.connect()
  const fixture=await seedResearchPins(admin),document=fixture.documents.d1
  const representation=(await admin.query('SELECT * FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
  const id=randomUUID()
  await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,$4,'ARTICLE',$5)`,[id,document.sourceDocumentId,document.sourceRepresentationRevisionId,fixture.revisions.article,{article: REFERENCE_ARTICLE}])
  const client=await source.connect()
  try {await client.query('BEGIN');await initializeDurableExtraction(client,id,{projectContextId:fixture.projectContextId,sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,schemaRevisionId:fixture.revisions.article,schemaTree:ARTICLE_TREE,strategy:'ARTICLE', preprocessId:representation.preprocessId,requestedModels:null,requestedSettings:{article: REFERENCE_ARTICLE}});await client.query('COMMIT')}finally{client.release()}
  const repository=createDurableRepository(fixture.accountId,source)
  await assert.rejects(createDurableRepository(randomUUID(),source).read(id),DurableNotFound)
  await assert.rejects(repository.read(randomUUID()),DurableNotFound)
  let state=await repository.read(id),head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const pause={id:randomUUID(),expectedVersion:state.controlVersion,action:'pause'}
  assert.deepEqual(await repository.command(id,pause),await repository.command(id,pause))
  await assert.rejects(repository.command(id,{...pause,action:'stop'}),DurableConflict)
  await assert.rejects(repository.command(id,{id:randomUUID(),expectedVersion:0,action:'resume'}),DurableConflict)
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'resume'})
  assert.equal((await repository.read(id)).pendingResume,true)
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'editing'})
  assert.equal((await repository.read(id)).pendingResume,false)
  const claim=(await admin.query('SELECT extraction_runtime.claim($1,$2,$3) AS v',[id,head.attemptId,randomUUID()])).rows[0].v
  await admin.query('SELECT extraction_runtime.acknowledge($1,$2,$3,false,NULL)',[id,head.attemptId,claim.epoch])
  const node=ARTICLE_TREE.schemaNodes[0]
  const values=Array.from({length:503},(_,index)=>({id:`v${index}`,recordId:`record${index}`,fieldId:node.id,path:['records',index,node.name],selectionId:head.selectionId,schemaRevisionId:fixture.revisions.article,node,modelValue:`title ${index}`,evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}))
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,1,$3,$4,$5,'{}')`,[randomUUID(),id,head.selectionId,'a'.repeat(64),JSON.stringify(values)])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=1 WHERE id=$1',[id])
  const correction={expectedRevision:0,snapshotVersion:1,action:'EDITED',value:'corrected ungrounded',included:true,evidence:[]}
  const raced=await Promise.allSettled([repository.saveCorrection(id,'v0',correction,async()=>{}),repository.saveCorrection(id,'v0',{...correction,value:'another correction'},async()=>{})])
  assert.equal(raced.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(raced.filter(r=>r.status==='rejected'&&r.reason instanceof DurableConflict).length,1)
  const first=await repository.page(id,{limit:500})
  assert.equal(first.total,503);assert.equal(first.values[0].correction.revision,1)
  await repository.saveCorrection(id,'v0',{...correction,expectedRevision:1,value:'later correction'},async()=>{})
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,2,$3,$4,$5,'{}')`,[randomUUID(),id,head.selectionId,'b'.repeat(64),JSON.stringify([...values,{...values[0],id:'v503',recordId:'extra'}])])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=2 WHERE id=$1',[id])
  const last=await repository.page(id,first.next!)
  assert.equal(last.snapshotVersion,1);assert.equal(last.feedbackVersion,1);assert.equal(last.values.length,3)
  assert.deepEqual([...first.values,...last.values].map(v=>v.id),values.map(v=>v.id))
  assert.equal((await repository.page(id,{snapshotVersion:1,feedbackVersion:1})).values[0].correction.revision,1)
  await assert.rejects(repository.finalize(id,{snapshotVersion:1,feedbackVersion:2}),/Review each saved value/)
  const numeric=randomUUID(),tree={...ARTICLE_TREE,schemaNodes:[{...node,type:'number'}]}
  await admin.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope") SELECT $1,"extractionSchemaId",2,'RESEARCHER_EDIT',$2,'document' FROM public."schemaRevision" WHERE id=$3`,[numeric,tree,fixture.revisions.article])
  state=await repository.read(id)
  const pending=await repository.saveSelection(id,{expectedVersion:state.controlVersion,schemaRevisionId:numeric,method:{models:null,settings:{article: REFERENCE_ARTICLE}}})
  assert.equal((await repository.feedback(fixture.projectContextId,id,pending.selectionId))[0].targetCompatibility,'incompatible')
  assert.equal((await repository.feedback(fixture.projectContextId,id,pending.selectionId))[0].sourceDocumentId,document.sourceDocumentId)
  assert.equal((await repository.feedback(fixture.projectContextId,id,head.selectionId))[0].targetCompatibility,'compatible')
  await assert.rejects(repository.feedback(fixture.projectContextId,id,randomUUID()),DurableNotFound)
  await assert.rejects(createDurableRepository(randomUUID(),source).feedback(fixture.projectContextId,id,pending.selectionId),DurableNotFound)
  await repository.adoptSelection(id,{expectedVersion:pending.controlVersion,selectionId:pending.selectionId,reprocessValueIds:[]})
  const preserved=await repository.page(id)
  assert.equal(preserved.values[0].modelValue,'title 0')
  assert.equal(preserved.values[0].selectionId,head.selectionId)
  assert.equal(preserved.values[0].correction.revision,2)
  assert.equal(preserved.values[0].historicalCorrection,null)
  assert.equal((await repository.feedback(fixture.projectContextId,id))[0].targetCompatibility,'incompatible')
  const producing=(await repository.read(id)).selection
  const numericValue={...values[0],selectionId:producing.id,schemaRevisionId:numeric,node:tree.schemaNodes[0],modelValue:42}
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,3,$3,$4,$5,'{}')`,[randomUUID(),id,producing.id,'c'.repeat(64),JSON.stringify([numericValue])])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=3 WHERE id=$1',[id])
  await repository.saveCorrection(id,'v0',{...correction,expectedRevision:2,snapshotVersion:3,value:43},async()=>{})
  const oldText=await repository.page(id,{snapshotVersion:1})
  assert.equal(oldText.values[0].modelValue,'title 0');assert.equal(oldText.values[0].correction,null)
  assert.equal(oldText.values[0].historicalCorrection.decision.value,43)
  assert.equal((await repository.page(id,{snapshotVersion:1,feedbackVersion:2})).values[0].correction.decision.value,'later correction')
  await repository.saveCorrection(id,'v0',{...correction,expectedRevision:3,snapshotVersion:3,action:'APPROVED'},async()=>{})
  await repository.finalize(id,{snapshotVersion:3,feedbackVersion:4})
  const finalized=await repository.page(id,{snapshotVersion:3,feedbackVersion:4})
  assert.equal(finalized.finalization?.snapshotVersion,3)
  assert.equal(finalized.finalization?.feedbackVersion,4)
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,4,$3,$4,$5,'{}')`,[randomUUID(),id,producing.id,'d'.repeat(64),JSON.stringify([{...numericValue,modelValue:44}])])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=4 WHERE id=$1',[id])
  assert.equal((await repository.page(id)).values[0].correction,null)
  assert.equal((await repository.page(id)).finalization,null)
  assert.deepEqual((await repository.page(id,{snapshotVersion:3,feedbackVersion:4})).finalization,finalized.finalization)
  await assert.rejects(repository.finalize(id,{snapshotVersion:4,feedbackVersion:4}),/Review each saved value/)
  const runtime=createDisposableRuntime(source),references=createGarbageReferences(runtime)
  const extractionPersistence=createResearcherExtractionPersistence(fixture.accountId,{
    enqueue:async()=>{throw new Error('Unexpected extraction admission')},statuses:async()=>new Map(),
  },{database:runtime})
  assert.equal((await extractionPersistence.readExtractionAttempt(id))?.executionStatus,'PAUSED')
  assert.equal((await extractionPersistence.readExtractionAttempt(id))?.finalizedReview?.snapshotVersion,3)
  const reopened = await extractionPersistence.readDocumentExtractions({sourceDocumentId:document.sourceDocumentId})
  assert.equal(reopened?.latestReviewed?.extractionId,id)
  assert.equal(reopened?.latestReviewed?.schemaRevisionId,numeric)
  assert.equal(reopened?.latestAttempt?.schemaRevisionId,numeric)
  const earlier = await extractionPersistence.readDocumentExtractions({
    sourceDocumentId:document.sourceDocumentId,extractionId:id,snapshotVersion:1,
  })
  assert.equal(earlier?.latestAttempt?.schemaRevisionId,fixture.revisions.article)
  assert.equal(earlier?.latestReviewed?.schemaRevisionId,numeric)
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'resume'})
  const dispatched:string[]=[]
  await reconcileDurableAttempts(async attempt=>{dispatched.push(attempt.workflowId)},source)
  await reconcileDurableAttempts(async attempt=>{dispatched.push(attempt.workflowId)},source)
  assert.equal(dispatched.length,1)
  await reconcileDurableAttempts(async()=>{},source,async ids=>new Map(ids.map(id=>[id,'ERROR'])))
  assert.equal((await repository.read(id)).status,'FAILED')
  // A completed result survives terminal acknowledgement failure. A proof
  // from an earlier attempt cannot complete a linked replacement.
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'retry'})
  head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const proof={attemptId:head.attemptId,generation:head.generation,selectionId:head.selectionId,complete:true}
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
    SELECT $1,"extractionId",5,"selectionId",$3,values,$4 FROM extraction_runtime.snapshot WHERE "extractionId"=$2 AND version=4`,
    [randomUUID(),id,'e'.repeat(64),{finalizedAttempt:{...proof,attemptId:randomUUID()}}])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=5 WHERE id=$1',[id])
  await reconcileDurableAttempts(async()=>{},source,async ids=>new Map(ids.map(id=>[id,'ERROR'])))
  assert.equal((await repository.read(id)).status,'FAILED')
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'retry'})
  head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const finalClaim=(await admin.query('SELECT extraction_runtime.claim($1,$2,$3) AS v',[id,head.attemptId,randomUUID()])).rows[0].v
  const finalCoverage={finalizedAttempt:{attemptId:head.attemptId,generation:head.generation,selectionId:head.selectionId,complete:true}}
  await assert.rejects(admin.query('SELECT extraction_runtime.publish_snapshot($1,$2,$3,$4,$5,$6,$7)',
    [id,head.attemptId,finalClaim.epoch,randomUUID(),head.selectionId,JSON.stringify([]),{finalizedAttempt:{...proof,attemptId:randomUUID()}}]))
  await admin.query('SELECT extraction_runtime.publish_snapshot($1,$2,$3,$4,$5,$6,$7)',
    [id,head.attemptId,finalClaim.epoch,randomUUID(),head.selectionId,JSON.stringify([]),finalCoverage])
  const pausing={id:randomUUID(),expectedVersion:(await repository.read(id)).controlVersion,action:'pause'},paused=await repository.command(id,pausing)
  await admin.query('UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1',[id])
  await reconcileDurableAttempts(async()=>{},source,async ids=>new Map(ids.map(id=>[id,'ERROR'])))
  assert.equal((await repository.read(id)).status,'COMPLETED')
  // Completion keeps the control version, so a Stop or Pause read before it still matches.
  for(const action of ['stop','pause'])
    await assert.rejects(repository.command(id,{id:randomUUID(),expectedVersion:paused.controlVersion,action}),
      error=>error instanceof DurableConflict&&error.message==='The Extraction is complete.')
  assert.deepEqual(await repository.command(id,pausing),paused)
  state=await repository.read(id)
  assert.equal(state.status,'COMPLETED');assert.equal(state.controlVersion,paused.controlVersion)
  const afterCompletion=await repository.saveSelection(id,{expectedVersion:state.controlVersion,schemaRevisionId:numeric,method:{models:null,settings:{article: REFERENCE_ARTICLE}}})
  await repository.adoptSelection(id,{expectedVersion:afterCompletion.controlVersion,selectionId:afterCompletion.selectionId,reprocessValueIds:[]})
  await repository.command(id,{id:randomUUID(),expectedVersion:(await repository.read(id)).controlVersion,action:'resume'})
  head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const stoppedClaim=(await admin.query('SELECT extraction_runtime.claim($1,$2,$3) AS v',[id,head.attemptId,randomUUID()])).rows[0].v
  await admin.query('SELECT extraction_runtime.publish_snapshot($1,$2,$3,$4,$5,$6,$7)',
    [id,head.attemptId,stoppedClaim.epoch,randomUUID(),head.selectionId,JSON.stringify([]),
      {finalizedAttempt:{attemptId:head.attemptId,generation:head.generation,selectionId:head.selectionId,complete:true}}])
  await admin.query('UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1',[id])
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'stop'})
  await reconcileDurableAttempts(async()=>{},source,async ids=>new Map(ids.map(id=>[id,'ERROR'])))
  assert.equal((await repository.read(id)).status,'STOPPED')
  assert.equal((await extractionPersistence.readExtractionAttempt(id))?.executionStatus,'STOPPED')
  await assert.rejects(repository.command(id,{id:randomUUID(),expectedVersion:(await repository.read(id)).controlVersion,action:'resume'}),DurableConflict)
  const ref=representation.artifactReference
  assert.equal(await references.packageIsReferenced(ref),true)
  assert.equal((await admin.query('SELECT extraction_runtime.read_deleted_graph($1,$2) AS graph',[id,head.fence])).rows[0].graph,null)
  await admin.query('DELETE FROM public."sourceDocument" WHERE id=$1',[document.sourceDocumentId])
  head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  assert.equal(head.deleted,true);assert.equal(head.intent,'STOP')
  assert.equal((await admin.query('SELECT extraction_runtime.read_deleted_graph($1,$2) AS graph',[id,head.fence+1])).rows[0].graph,null)
  const graph=(await admin.query('SELECT extraction_runtime.read_deleted_graph($1,$2) AS graph',[id,head.fence])).rows[0].graph
  assert.ok(graph.attempts.length>=4);assert.deepEqual(graph.captures,[])
  await assert.rejects(admin.query('SELECT extraction_runtime.claim($1,$2,$3)',[id,head.attemptId,randomUUID()]))
  assert.equal(await references.packageIsReferenced(ref),true)
  assert.ok((await references.referencedPreprocessIds()).has(representation.preprocessId))
  const live=async(ids:readonly string[])=>new Map(ids.map(id=>[id,'PENDING']))
  assert.equal(await collectDeletedDurableGraphs(live,source),0)
  assert.equal(await collectDeletedDurableGraphs(async()=>new Map(),source),1)
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM extraction_runtime.correction WHERE "extractionId"=$1',[id])).rows[0].n,0)
  await runtime.close()
})

test('deleted durable graphs retain their pins until fenced worker history removal succeeds',async t=> {
  const base=process.env.EXTRACTION_TEST_DATABASE_URL
  if(!base)throw new Error('Set EXTRACTION_TEST_DATABASE_URL to a guarded disposable target.')
  const target=await provisionDatabase(base,`free_test_durable_history_gc_${randomBytes(5).toString('hex')}`)
  const admin=new Client({connectionString:target.url}),source=new Pool({connectionString:target.url,max:4})
  t.after(async()=>{await source.end();await admin.end();await target.drop()})
  await migrate(target.url);await admin.connect()
  const fixture=await seedResearchPins(admin),document=fixture.documents.d1,id=randomUUID()
  const representation=(await admin.query('SELECT * FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
  await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
    VALUES ($1,$2,$3,$4,'ARTICLE',$5)`,[id,document.sourceDocumentId,document.sourceRepresentationRevisionId,fixture.revisions.article,{article: REFERENCE_ARTICLE}])
  await admin.query('BEGIN')
  try {
    await initializeDurableExtraction(admin as never,id,{projectContextId:fixture.projectContextId,
      sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,schemaRevisionId:fixture.revisions.article,
      schemaTree:ARTICLE_TREE,strategy:'ARTICLE', preprocessId:representation.preprocessId,
      requestedModels:null,requestedSettings:{article: REFERENCE_ARTICLE}})
    await admin.query('COMMIT')
  } catch(error) {await admin.query('ROLLBACK');throw error}
  const initial=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const node=ARTICLE_TREE.schemaNodes[0]
  const value={id:'saved',recordId:'record',fieldId:node.id,path:['records',0,node.name],selectionId:initial.selectionId,
    schemaRevisionId:fixture.revisions.article,node,modelValue:'Retained',evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}
  await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
    VALUES ($1,$2,1,$3,$4,$5,'{}')`,[randomUUID(),id,initial.selectionId,'a'.repeat(64),JSON.stringify([value])])
  await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=1 WHERE id=$1',[id])
  await createDurableRepository(fixture.accountId,source).saveCorrection(id,'saved',
    {snapshotVersion:1,expectedRevision:0,action:'APPROVED',evidence:[]},async()=>{})
  await admin.query('DELETE FROM public."projectContext" WHERE id=$1',[fixture.projectContextId])
  const deleted=(await admin.query('SELECT deleted,fence FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  assert.equal(deleted.deleted,true)
  const [{workflowId}]=(await admin.query('SELECT "workflowId" FROM extraction_runtime.attempt WHERE "extractionId"=$1',[id])).rows
  const runtime=createDisposableRuntime(source),references=createGarbageReferences(runtime)
  const retained=async()=> {
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM extraction_runtime.head WHERE id=$1',[id])).rows[0].n,1)
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM extraction_runtime.correction WHERE "extractionId"=$1',[id])).rows[0].n,1)
    assert.equal(await references.packageIsReferenced(representation.artifactReference),true)
    assert.ok((await references.referencedPreprocessIds()).has(representation.preprocessId))
  }
  const cancelled:string[]=[],removals:Array<[string,number]>=[]
  let allowed=false,failed=false,changeFence=false
  const history={
    cancelQueued:async(identity:string)=>{cancelled.push(identity)},
    remove:async(extractionId:string,fence:number)=> {
      removals.push([extractionId,fence])
      if(failed)throw new Error('Worker history removal failed')
      if(changeFence)await admin.query('UPDATE extraction_runtime.head SET fence=fence+1 WHERE id=$1',[id])
      return allowed
    },
  }
  const statuses=(status:string)=>async(ids:readonly string[])=>new Map(ids.map(identity=>[identity,status]))
  for(const status of ['ENQUEUED','PENDING','DELAYED']) {
    assert.equal(await collectDeletedDurableGraphs(statuses(status),source,history),0)
    await retained()
  }
  assert.deepEqual(cancelled,[workflowId])
  assert.deepEqual(removals,[])
  // CANCELLED alone cannot prove native quiescence; a false/failed worker
  // response retains all ownership until a later reconciliation retries it.
  assert.equal(await collectDeletedDurableGraphs(statuses('CANCELLED'),source,history),0)
  await retained()
  failed=true
  await assert.rejects(collectDeletedDurableGraphs(statuses('CANCELLED'),source,history),/Worker history removal failed/)
  await retained()
  failed=false;allowed=true;changeFence=true
  assert.equal(await collectDeletedDurableGraphs(statuses('CANCELLED'),source,history),0)
  await retained()
  assert.deepEqual(removals,Array.from({length:3},()=>[id,deleted.fence]))
  changeFence=false
  assert.equal(await collectDeletedDurableGraphs(statuses('CANCELLED'),source,history),1)
  assert.deepEqual(removals.at(-1),[id,deleted.fence+1])
  for(const table of ['head','correction','attempt','snapshot']) {
    const key=table==='head'?'id':'"extractionId"'
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM extraction_runtime.${table} WHERE ${key}=$1`,[id])).rows[0].n,0)
  }
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM extraction_runtime."feedbackHead" WHERE id=$1',[fixture.projectContextId])).rows[0].n,0)
  assert.equal(await references.packageIsReferenced(representation.artifactReference),false)
  assert.ok(!(await references.referencedPreprocessIds()).has(representation.preprocessId))
  await runtime.close()
})

test('a Value Disagreement decision binds to its readings: choices apply until the readings change',async t=> {
  const base=process.env.EXTRACTION_TEST_DATABASE_URL!
  const target=await provisionDatabase(base,`free_test_disagreement_review_${randomBytes(5).toString('hex')}`)
  const admin=new Client({connectionString:target.url}),source=new Pool({connectionString:target.url,max:4})
  t.after(async()=>{await source.end();await admin.end();await target.drop()})
  await migrate(target.url);await admin.connect()
  const fixture=await seedResearchPins(admin),document=fixture.documents.d1
  const representation=(await admin.query('SELECT * FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
  const id=randomUUID()
  await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,$4,'ARTICLE',$5)`,[id,document.sourceDocumentId,document.sourceRepresentationRevisionId,fixture.revisions.article,{article: REFERENCE_ARTICLE}])
  const client=await source.connect()
  try {await client.query('BEGIN');await initializeDurableExtraction(client,id,{projectContextId:fixture.projectContextId,sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,schemaRevisionId:fixture.revisions.article,schemaTree:ARTICLE_TREE,strategy:'ARTICLE', preprocessId:representation.preprocessId,requestedModels:null,requestedSettings:{article: REFERENCE_ARTICLE}});await client.query('COMMIT')}finally{client.release()}
  const repository=createDurableRepository(fixture.accountId,source)
  const head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  const readings=(values:unknown[],segment='p3_s0')=>values.map(reading=>({value:reading,segments:[segment]}))
  const saved={recordId:'record',selectionId:head.selectionId,schemaRevisionId:fixture.revisions.article,evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}
  const node=ARTICLE_TREE.schemaNodes[0]
  const title=(values:unknown[],segment?:string)=>({...saved,id:'title-value',fieldId:node.id,path:['records',0,node.name],node,modelValue:null,
    disagreement:[{path:[],alternatives:readings(values,segment)}]})
  const workNode={id:'work',name:'work',type:'object' as const,children:[{id:'t',name:'title',type:'string' as const},{id:'y',name:'year',type:'integer' as const}]}
  const work=(years?:number[])=>({...saved,id:'work-value',fieldId:'work',path:['records',0,'work'],node:workNode,
    modelValue:{title:'Article title',year:null},...years?{disagreement:[{path:['y'],alternatives:readings(years)}]}:{}})
  const plain={...saved,id:'plain-value',fieldId:node.id,path:['records',0,node.name],node,modelValue:'Plain'}
  const publish=async(version:number,values:unknown[])=> {
    await admin.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,$3,$4,$5,$6,'{}')`,[randomUUID(),id,version,head.selectionId,'a'.repeat(64),JSON.stringify(values)])
    await admin.query('UPDATE extraction_runtime.head SET "snapshotVersion"=$2 WHERE id=$1',[id,version])
  }
  const decide=(valueId:string,snapshotVersion:number,expectedRevision:number,decision:Record<string,unknown>)=>
    repository.saveCorrection(id,valueId,{snapshotVersion,expectedRevision,...decision},async()=>{})
  const byId=async(feedbackVersion?:number)=>new Map((await repository.page(id,{feedbackVersion})).values.map(value=>[value.id,value]))
  await publish(1,[title(['A','C']),work(),plain])
  assert.deepEqual((await repository.page(id,{})).reviewCounts,{required:3,approved:0,edited:0,rejected:0,toCheck:3})
  const unchosen=/Choose one reading for each part of this value whose readings disagree\./
  await assert.rejects(decide('title-value',1,0,{action:'APPROVED'}),unchosen)
  await assert.rejects(decide('title-value',1,0,{action:'APPROVED',choices:[{path:[],value:'D'}]}),unchosen)
  await assert.rejects(decide('plain-value',1,0,{action:'APPROVED',choices:[{path:[],value:'Plain'}]}),unchosen)
  await decide('title-value',1,0,{action:'APPROVED',choices:[{path:[],value:'A'}],value:'untrusted'})
  await decide('work-value',1,0,{action:'REJECTED'})
  await decide('plain-value',1,0,{action:'APPROVED'})
  let values=await byId()
  assert.deepEqual(values.get('title-value')!.correction.decision.choices,[{path:[],value:'A'}])
  assert.equal(values.get('title-value')!.correction.decision.value,'A')
  assert.deepEqual((await repository.page(id,{})).reviewCounts,{required:3,approved:2,edited:0,rejected:1,toCheck:0})
  const original=await repository.finalize(id,{snapshotVersion:1,feedbackVersion:3})
  // The same readings found in more places keep the choice; a second part of the rejected object comes to disagree.
  await publish(2,[title(['C','A'],'p9_s0'),work([1827,1828])])
  values=await byId()
  assert.equal(values.get('title-value')!.correction.decision.value,'A')
  assert.equal(values.get('work-value')!.correction,null)
  assert.equal(values.get('work-value')!.historicalCorrection.decision.action,'REJECTED')
  assert.equal(values.get('work-value')!.correctionCompatibility,'incompatible')
  assert.deepEqual((await repository.page(id,{})).reviewCounts,{required:2,approved:1,edited:0,rejected:0,toCheck:1})
  await assert.rejects(repository.finalize(id,{snapshotVersion:2,feedbackVersion:3}),/Review each saved value/)
  assert.ok((await repository.history(id)).corrections.some(correction=>correction.valueId==='work-value' && correction.decision.action==='REJECTED'))
  assert.deepEqual(await repository.finalize(id,{snapshotVersion:1,feedbackVersion:3}),original)
  // Another reading moves the choice to history too.
  await publish(3,[title(['A','C','D']),work([1827,1828])])
  values=await byId()
  assert.equal(values.get('title-value')!.correction,null)
  assert.deepEqual(values.get('title-value')!.historicalCorrection.decision.choices,[{path:[],value:'A'}])
  assert.deepEqual((await repository.page(id,{})).reviewCounts,{required:2,approved:0,edited:0,rejected:0,toCheck:2})
  // A chosen reading and a cell edit in one value, saved in either order: both stand in the reviewed value.
  const findNode={id:'find',name:'find',type:'object' as const,children:[{id:'y',name:'year',type:'integer' as const},
    {id:'items',name:'items',type:'array' as const,children:[{id:'count',name:'count',type:'integer' as const}]}]}
  const find=(record:number)=>({...saved,id:`find-${record}`,recordId:`record-${record}`,fieldId:'find',path:['records',record,'find'],node:findNode,
    modelValue:{year:null,items:[{count:1}]},disagreement:[{path:['y'],alternatives:readings([1850,1851])}]})
  await publish(4,[find(0),find(1)])
  const choose={action:'APPROVED',choices:[{path:['y'],value:1851}]}
  const countCell=(record:number)=>['records',record,'find','items',0,'count']
  const editCount=(record:number,expectedRevision:number)=>
    repository.saveCellApproval(id,`find-${record}`,{snapshotVersion:4,expectedRevision,path:countCell(record),value:2})
  const chosenFirst=await decide('find-0',4,0,choose)
  await editCount(0,chosenFirst.revision)
  const editedFirst=await editCount(1,0)
  await decide('find-1',4,editedFirst.revision,choose)
  values=await byId()
  for(const record of [0,1]) {
    const value=values.get(`find-${record}`)!
    assert.deepEqual(value.editedCells,[{path:countCell(record),value:2}])
    assert.deepEqual(reviewedValue(value),{year:1851,items:[{count:2}]})
  }
})

test('the review page reads the run diagnostics of the completion snapshot shown, and a reprocessed attempt never inherits them',async t=> {
  const base=process.env.EXTRACTION_TEST_DATABASE_URL
  if(!base)throw new Error('Set EXTRACTION_TEST_DATABASE_URL to an explicit disposable free_test_* target.')
  const target=await provisionDatabase(base,`free_test_durable_diagnostics_${randomBytes(5).toString('hex')}`)
  const admin=new Client({connectionString:target.url}),source=new Pool({connectionString:target.url,max:4})
  t.after(async()=>{await source.end();await admin.end();await target.drop()})
  await migrate(target.url);await admin.connect()
  const fixture=await seedResearchPins(admin),document=fixture.documents.d1
  const representation=(await admin.query('SELECT * FROM public."sourceRepresentationRevision" WHERE id=$1',[document.sourceRepresentationRevisionId])).rows[0]
  const id=randomUUID()
  await admin.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,$4,'ARTICLE',$5)`,[id,document.sourceDocumentId,document.sourceRepresentationRevisionId,fixture.revisions.article,{article: REFERENCE_ARTICLE}])
  const client=await source.connect()
  try {await client.query('BEGIN');await initializeDurableExtraction(client,id,{projectContextId:fixture.projectContextId,sourceRepresentationRevisionId:document.sourceRepresentationRevisionId,schemaRevisionId:fixture.revisions.article,schemaTree:ARTICLE_TREE,strategy:'ARTICLE', preprocessId:representation.preprocessId,requestedModels:null,requestedSettings:{article: REFERENCE_ARTICLE}});await client.query('COMMIT')}finally{client.release()}
  const repository=createDurableRepository(fixture.accountId,source)
  const node=ARTICLE_TREE.schemaNodes[0]
  const publish=(head:{attemptId:string;selectionId:string},epoch:number,identity:string,values:unknown[],coverage:Record<string,unknown>)=>
    admin.query('SELECT extraction_runtime.publish_snapshot($1,$2,$3,$4,$5,$6,$7) AS v',[id,head.attemptId,epoch,identity,head.selectionId,JSON.stringify(values),coverage]).then(result=>result.rows[0].v)
  const valueOf=(head:{selectionId:string},schemaRevisionId:string,modelValue:string)=>({id:'title',recordId:'document',fieldId:node.id,path:['records',0,node.name],
    selectionId:head.selectionId,schemaRevisionId,node,modelValue,evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]})
  // Issue entries as the Article method returns them: `detail` is a JSON string, `path` the record's field.
  const issue=(code:string,detail:unknown)=>({code,detail:JSON.stringify(detail),record:0,path:['records',0,node.name]})
  const issues=[issue('resolved_value',{path:[node.name],chosen:'Kept',alternatives:['Kept','Other']}),
    issue('dropped_items',{path:[node.name],dropped:['Gone'],of:['Another work']}),
    issue('uncertain_items',{path:[node.name],items:[{index:1,of:'',label:'UNSURE'}]})]
  let head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  let claim=(await admin.query('SELECT extraction_runtime.claim($1,$2,$3) AS v',[id,head.attemptId,randomUUID()])).rows[0].v
  const generation=head.sourcePin.generation
  const record=await publish(head,claim.epoch,randomUUID(),[valueOf(head,fixture.revisions.article,'Kept')],
    {sourceGeneration:generation,processingComplete:true,completedScopes:{},historicalProposals:{},diagnostics:{issues,seconds:1.5}})
  const finalizedAttempt={attemptId:head.attemptId,generation:head.generation,selectionId:head.selectionId,complete:true}
  const completion={sourceGeneration:generation,finalizedAttempt,diagnostics:{issues}},identity=randomUUID()
  const completed=await publish(head,claim.epoch,identity,[],completion)
  // The given completion coverage is stored as given; only the producer's bookkeeping keys are merged in.
  assert.deepEqual(completed.coverage.diagnostics,{issues})
  assert.deepEqual(completed.coverage.finalizedAttempt,finalizedAttempt)
  // A replayed completion publication is the same snapshot: nothing new, nothing duplicated.
  assert.deepEqual(await publish(head,claim.epoch,identity,[],completion),completed)
  const shown=await repository.page(id)
  assert.equal(shown.snapshotVersion,completed.version);assert.equal(shown.snapshotVersion,record.version+1)
  assert.deepEqual(shown.coverage.diagnostics,{issues})
  assert.deepEqual(shown.coverage.finalizedAttempt,finalizedAttempt)
  assert.equal(shown.coverage.sourceGeneration,generation)
  assert.deepEqual((await repository.page(id,{snapshotVersion:record.version})).coverage.diagnostics,{issues,seconds:1.5})
  assert.equal(await admin.query('SELECT extraction_runtime.acknowledge($1,$2,$3,true,NULL) AS v',[id,head.attemptId,claim.epoch]).then(result=>result.rows[0].v),'COMPLETED')
  // Reprocess under new inputs: a new generation and attempt whose run reports no diagnostics shows none of the old ones.
  const revised=randomUUID()
  await admin.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope") SELECT $1,"extractionSchemaId",2,'RESEARCHER_EDIT',"schemaTree",'document' FROM public."schemaRevision" WHERE id=$2`,[revised,fixture.revisions.article])
  let state=await repository.read(id)
  const selected=await repository.saveSelection(id,{expectedVersion:state.controlVersion,schemaRevisionId:revised,method:{models:null,settings:{article: REFERENCE_ARTICLE}}})
  await repository.adoptSelection(id,{expectedVersion:selected.controlVersion,selectionId:selected.selectionId,reprocessValueIds:['title']})
  state=await repository.read(id)
  await repository.command(id,{id:randomUUID(),expectedVersion:state.controlVersion,action:'resume'})
  const previous=head
  head=(await admin.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
  assert.notEqual(head.attemptId,previous.attemptId);assert.ok(head.generation>previous.generation)
  claim=(await admin.query('SELECT extraction_runtime.claim($1,$2,$3) AS v',[id,head.attemptId,randomUUID()])).rows[0].v
  await publish(head,claim.epoch,randomUUID(),[valueOf(head,revised,'Reread')],
    {sourceGeneration:generation,processingComplete:true,completedScopes:{},historicalProposals:{}})
  assert.equal((await repository.page(id)).coverage.diagnostics,undefined)
  await publish(head,claim.epoch,randomUUID(),[],{sourceGeneration:generation,
    finalizedAttempt:{attemptId:head.attemptId,generation:head.generation,selectionId:head.selectionId,complete:true}})
  const reprocessed=await repository.page(id)
  assert.equal(reprocessed.values[0].modelValue,'Reread')
  assert.equal(reprocessed.coverage.finalizedAttempt.attemptId,head.attemptId)
  assert.equal(reprocessed.coverage.diagnostics,undefined)
  // The earlier snapshot keeps its own diagnostics.
  assert.deepEqual((await repository.page(id,{snapshotVersion:completed.version})).coverage.diagnostics,{issues})
})
