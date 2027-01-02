import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { batchExecutionStatus } from './batch.js'
import { medianPageRate } from './conversion-estimate.js'
import { durableCellApprovalSchema, durableValueSchema, plannedRecords } from './durable-contract.js'
import { boxEvidenceSchema, evidenceAnchorIdOf, plainEvidenceLink, unifiedEvidenceLink } from './kei-evidence.js'
import { projectEvidenceLink } from './durable-review.js'
import { correctionSourceContext, stripDisplayEvidence } from './durable-feedback.js'
import { segmentPage, type ParsedDocument } from './parsed-document.js'
import { originPages } from './value-disagreement.js'
import { cellNode, tableCellReview } from './table-cell-review.js'
import { reviewedValue } from './value-disagreement.js'
import type { SchemaNode } from './schema.js'

test('a paused batch remains open until all members are terminal', () => {
  const status = (...states: Parameters<typeof batchExecutionStatus>[0][number]['executionStatus'][]) =>
    batchExecutionStatus(states.map(executionStatus => ({ executionStatus })))
  assert.equal(status('QUEUED', 'QUEUED'), 'QUEUED')
  assert.equal(status('COMPLETED', 'QUEUED'), 'RUNNING')
  assert.equal(status('COMPLETED', 'PAUSED'), 'RUNNING')
  assert.equal(status('COMPLETED', 'FAILED', 'STOPPED'), 'COMPLETED')
})

test('page-rate calibration uses the median and only the overhead of the active worker', () => {
  const samples = [{ ms: 12000, pages: 2 }, { ms: 8000, pages: 1 }, { ms: 999999, pages: 1 }]
  assert.equal(medianPageRate(samples), 8000)
  assert.equal(medianPageRate(samples, 3000), 5000)
  assert.equal(medianPageRate(samples.slice(0, 2)), 7000)
  assert.equal(medianPageRate(samples.slice(0, 2), 15000), 0)
})

test('only original populated scalar table cells can supply a whole value approval', () => {
  const table: SchemaNode = {id:'table',name:'table',type:'array',children:[
    {id:'count',name:'count',type:'integer'}, {id:'enum',name:'label',type:'string'},
  ]}
  const path = ['records',0,'details']
  const rows = [{count:0,label:'A'},{count:null,label:''}]
  const value = {node:table,path,modelValue:rows,processing:'saved' as const}
  assert.deepEqual(tableCellReview(value),{
    paths:[[...path,0,'count'],[...path,0,'label']],wholeValue:true,
  })
  const node: SchemaNode = {id:'details',name:'details',type:'object',children:[table,{id:'name',name:'name',type:'string'}]}
  assert.deepEqual(tableCellReview({...value,node,modelValue:{table:rows,name:'Manual check'}}),{
    paths:[[...path,'table',0,'count'],[...path,'table',0,'label']],wholeValue:false,
  })
  assert.deepEqual(tableCellReview({...value,processing:'unprocessed'}),{paths:[],wholeValue:false})
})

test('a cell approval names one path or several, never both or none', () => {
  const base = {snapshotVersion:1,expectedRevision:0,approved:true}, cell = ['records',0,'table',0,'count']
  assert.deepEqual(durableCellApprovalSchema.parse({...base,path:cell}).path,cell)
  assert.equal(durableCellApprovalSchema.parse({...base,paths:[cell,['records',0,'table',1,'count']]}).paths?.length,2)
  for (const invalid of [base,{...base,path:cell,paths:[cell]},{...base,paths:[]},{...base,paths:[[]]}])
    assert.equal(durableCellApprovalSchema.safeParse(invalid).success,false)
})

test('a cell edit names one cell and its value, in place of an approval', () => {
  const {approved: _approved,...base} = {snapshotVersion:1,expectedRevision:0,approved:true}, cell = ['records',0,'table',0,'count']
  assert.equal(durableCellApprovalSchema.parse({...base,path:cell,value:4}).value,4)
  for (const invalid of [{...base,path:cell},{...base,path:cell,value:4,approved:true},{...base,paths:[cell],value:4},
    {...base,path:cell,value:' '},{...base,path:cell,value:null},{...base,path:cell,value:[4]}])
    assert.equal(durableCellApprovalSchema.safeParse(invalid).success,false)
})

test('the reviewed value carries each edited cell in place of the one read, and only there', () => {
  const path = ['records',0,'table'], modelValue = [{count:0,label:'A'},{count:1,label:'B'}]
  const editedCells = [{path:[...path,1,'label'],value:'C'}]
  const table: SchemaNode = {id:'table',name:'table',type:'array',children:[{id:'count',name:'count',type:'integer'},{id:'label',name:'label',type:'string'}]}
  assert.deepEqual(reviewedValue({modelValue,path,editedCells}),[{count:0,label:'A'},{count:1,label:'C'}])
  assert.deepEqual(modelValue[1],{count:1,label:'B'})
  assert.equal(reviewedValue({modelValue,path}),modelValue)
  // A whole-value edit is the value: cell edits never apply over it.
  assert.deepEqual(reviewedValue({modelValue,path,editedCells,correction:{decision:{action:'EDITED',value:[]}}}),[])
  assert.equal(cellNode(table,[1,'label'])?.id,'label')
  assert.equal(cellNode(table,[1,'missing']),undefined)
})

test('a cell edit stays in the reviewed value when a reading beside it is chosen', () => {
  const path = ['records',0,'find'], modelValue = {year:null,items:[{count:1}]}
  const editedCells = [{path:[...path,'items',0,'count'],value:2}]
  const chosen = {decision:{action:'APPROVED',choices:[{path:['y'],value:1851}],value:{year:1851,items:[{count:1}]}}}
  assert.deepEqual(reviewedValue({modelValue,path,editedCells,correction:chosen}),{year:1851,items:[{count:2}]})
  assert.deepEqual(chosen.decision.value,{year:1851,items:[{count:1}]})
  // The same edits read over the model alone (the extracted value shown beside a decision) are not the chosen value's.
  assert.deepEqual(reviewedValue({modelValue,path,editedCells}),{year:null,items:[{count:2}]})
  assert.deepEqual(reviewedValue({modelValue,path,editedCells,correction:chosen}),{year:1851,items:[{count:2}]})
  // Asked for the reviewed value only where a decision changed it, the chosen readings still carry the edit.
  assert.deepEqual(reviewedValue({modelValue,path,editedCells,correction:chosen},null),{year:1851,items:[{count:2}]})
})

test('retained model Evidence preserves leaf attribution and rejects a different value or anchor',()=> {
  const producer={path:['records',0,'work','title'],segment:'p1_s1',page:1,bbox_pt:null,verbatim:true,
    linked_by:'verification',support:'literal',item:null,spans:[{segment:'p1_s1',start:7,end:11}],alternatives:[],
    precision:'segment',raw:'Book'}
  const value={id:'work-value',recordId:'own-source-record',fieldId:'work',path:['records',0,'work'],
    selectionId:randomUUID(),schemaRevisionId:randomUUID(),node:{id:'work',name:'work',type:'object',children:[{id:'title',name:'title',type:'string'}]},
    modelValue:{title:'Book'},evidence:[{anchorId:'a_p1_s1',occurrenceIds:[],producer}],grounding:'ungrounded',processing:'saved',lineage:[]}
  const saved=durableValueSchema.parse(value)
  assert.deepEqual(saved.evidence[0].producer,producer)
  assert.equal(durableValueSchema.safeParse({...value,evidence:[{...value.evidence[0],anchorId:'a_p2_s1'}]}).success,false)
  assert.equal(durableValueSchema.safeParse({...value,evidence:[{...value.evidence[0],producer:{...producer,path:['records',1,'work','title']}}]}).success,false)
  assert.equal(durableValueSchema.safeParse({...value,evidence:[{anchorId:'a_p1_s1',occurrenceIds:[]}]}).success,false)
})

test('Python version-3 producer Evidence satisfies the durable producer contract', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../apps/parsing_service/tests/fixtures/contracts/extract.result.v3.json', import.meta.url), 'utf8'))
  assert.ok(fixture.artifact.evidence.length > 0)
  for (const link of fixture.artifact.evidence) {
    const producer = durableValueSchema.shape.evidence.element.shape.producer.parse(link)
    assert.deepEqual(producer.path, link.path)
    assert.ok('segment' in producer)
    assert.equal(producer.segment, link.segment)
  }
})

test('a single-pass unified link keeps its spans as a lexical producer, not a stripped plain link', () => {
  const span = { segment: 'p1_s0', start: 3, end: 7 }
  const link = { path: ['records', 0, 'site'], segment: 'p1_s0', page: 1, bbox_pt: null, verbatim: true,
    linked_by: 'lexical', support: 'literal', spans: [span], alternatives: [], precision: 'segment', raw: 'Site', item: null }
  assert.deepEqual(durableValueSchema.shape.evidence.element.shape.producer.parse(link), link)
})

test('an Article version-1 link keeps its location as a plain producer and projects it outside grounding', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../apps/parsing_service/tests/fixtures/contracts/article-location-link.json', import.meta.url), 'utf8'))
  const producerSchema = durableValueSchema.shape.evidence.element.shape.producer
  const located = producerSchema.parse(fixture.with_location), plain = producerSchema.parse(fixture.without_location)
  assert.deepEqual(located, fixture.with_location)
  assert.deepEqual(plain, fixture.without_location)
  assert.ok(!('support' in located) && !('provenance' in located) && !('support' in plain) && !('provenance' in plain))
  const { spans: [span], raw } = fixture.with_location.location
  assert.equal([...fixture.passage_text].slice(span.start, span.end).join(''), raw)
  const link = plainEvidenceLink(located, 'a_p1_s3')
  assert.deepEqual(link.location, { textSpans: [span], raw })
  assert.ok(!('grounding' in link) && !('linkedBy' in link))
  const { location: _location, ...unlocated } = link
  assert.deepEqual(unlocated, plainEvidenceLink(plain, 'a_p1_s3'))
  const next = { segment: 'p2_s0', start: 0, end: 4 }
  const continued = { ...fixture.with_location, location: { spans: [span, next], raw: raw + '\ntext' } }
  const parsedContinued = producerSchema.parse(continued)
  assert.deepEqual(parsedContinued, continued)
  assert.ok(!('support' in parsedContinued))
  assert.deepEqual(plainEvidenceLink(parsedContinued, 'a_p1_s3').location,
    { textSpans: [span, next], raw: continued.location.raw })
  const coarse = { ...fixture.without_location, segment: next.segment, page: 2, precision: 'input', context: [span, next] }
  const parsedCoarse = producerSchema.parse(coarse)
  assert.deepEqual(parsedCoarse, coarse)
  assert.ok(!('support' in parsedCoarse))
  const coarseLink = plainEvidenceLink(parsedCoarse, 'a_p2_s0')
  assert.deepEqual(coarseLink.contextSpans, [span, next])
  assert.equal(coarseLink.precision, 'input')
  assert.equal('location' in coarseLink, false)
  // Locations are ordered ranges that include their primary segment.
  for (const location of [
    { spans: [{ ...span, segment: 'p1_s4' }], raw }, { spans: [{ ...span, end: span.start }], raw },
    { spans: [{ ...span, start: -1 }], raw }, { spans: [], raw }, { spans: [span, span], raw }, { spans: [next, span], raw },
    { spans: [span], raw: '' }, { spans: [span] }, { spans: [{ ...span, page: 1 }], raw }, { spans: [span], raw, boxes: [] },
  ]) assert.equal(producerSchema.safeParse({ ...fixture.with_location, location }).success, false, JSON.stringify(location))
})

test('a producer link keeps the value boxes the Parsing Service writes and projects them as valueBoxes', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../apps/parsing_service/tests/fixtures/contracts/value-mark-link.json', import.meta.url), 'utf8'))
  const producerSchema = durableValueSchema.shape.evidence.element.shape.producer
  for (const name of ['article', 'unified', 'without']) assert.deepEqual(producerSchema.parse(fixture[name]), fixture[name], name)
  const boxes = ([x0, y0, x1, y1]: number[]) => ({ x0, y0, x1, y1 })
  const article = plainEvidenceLink(producerSchema.parse(fixture.article) as Parameters<typeof plainEvidenceLink>[0], 'a_p1_s3')
  assert.deepEqual(article.valueBoxes, fixture.article.value_boxes_pt.map(boxes))
  assert.equal('valueBoxes' in plainEvidenceLink(producerSchema.parse(fixture.without) as Parameters<typeof plainEvidenceLink>[0], 'a_p1_s3'), false)
  assert.deepEqual(unifiedEvidenceLink(producerSchema.parse(fixture.unified) as Parameters<typeof unifiedEvidenceLink>[0], 'a_p2_s5').valueBoxes,
    fixture.unified.value_boxes_pt.map(boxes))
  assert.equal(producerSchema.safeParse({ ...fixture.article, value_boxes_pt: [[1, 1, 1, 2]] }).success, false)
})

test('a saved value accepts a protocol 1 support check and stays valid without one', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../apps/parsing_service/tests/fixtures/contracts/value-check.json', import.meta.url), 'utf8'))
  const saved = (node: { id: string; name: string }, modelValue: unknown) => ({ id: `${node.id}-value`, recordId: 'record', fieldId: node.id,
    path: ['records', 0, node.name], selectionId: '11111111-1111-4111-8111-111111111111',
    schemaRevisionId: '22222222-2222-4222-8222-222222222222', node, modelValue, evidence: [], grounding: 'ungrounded',
    processing: 'saved', lineage: [] })
  assert.ok(fixture.cases.length > 0)
  for (const { name, node, value, check } of fixture.cases) {
    const plain = saved(node, value)
    assert.deepEqual(durableValueSchema.parse(plain), plain, name)
    assert.deepEqual(durableValueSchema.parse({ ...plain, check }), { ...plain, check }, name)
  }
  const { node, value, check } = fixture.cases[0], [judgment] = check.judgments
  for (const invalid of [
    { ...check, judgments: [] }, { ...check, protocol: 2 }, { ...check, model: { threshold: 0.5 } }, { ...check, score: 0.9 },
    { ...check, judgments: [{ ...judgment, label: null }] }, { ...check, judgments: [{ ...judgment, label: 2 }] },
    { ...check, judgments: [{ ...judgment, status: 'no_evidence' }] }, { ...check, judgments: [{ ...judgment, status: 'supported' }] },
    { ...check, judgments: [{ ...judgment, input: 'not-a-digest' }] }, { ...check, judgments: [{ ...judgment, claim: 'kept text' }] },
    // A judgment names a scalar of its own value, never another record's or field's.
    { ...check, judgments: [{ ...judgment, path: ['records', 1, node.name] }] }, { ...check, judgments: [{ ...judgment, path: ['records', 0, 'other'] }] },
  ]) assert.equal(durableValueSchema.safeParse({ ...saved(node, value), check: invalid }).success, false, JSON.stringify(invalid))
})

test('versioned assessment judgments address populated original scalars once per technique', () => {
  const path=['records',0,'items']
  const value={id:'v',recordId:'r',fieldId:'items',path,selectionId:randomUUID(),schemaRevisionId:randomUUID(),
    node:{id:'items',name:'items',type:'object',children:[
      {id:'n',name:'n',type:'integer'},{id:'b',name:'b',type:'boolean'},
      {id:'empty',name:'empty',type:'string'},{id:'missing',name:'missing',type:'string'}]},
    modelValue:{n:0,b:false,empty:'',missing:null},evidence:[],
    grounding:'ungrounded',processing:'saved',lineage:[]}
  const token={technique:'token',path:[...path,'n'],status:'ok',label:0}
  const embedding={technique:'embedding',path:[...path,'n'],status:'unavailable',label:null,reason:'small_field'}
  const parse=(judgments:unknown[])=>durableValueSchema.safeParse({...value,check:{protocol:2,judgments}}).success
  assert.ok(parse([token,embedding,{...token,path:[...path,'b']}]))
  for (const bad of [[],[token,token],[{...token,label:null}],[{...embedding,label:1}],
    [{...token,path}],[{...token,path:[...path,'empty']}],[{...token,path:[...path,'missing']}],[{...token,path:['records',1,'items','n']}]]) {
    assert.equal(parse(bad),false)
  }
})

test('Value Disagreements retain typed alternatives at null places addressed by child id',()=> {
  const entry={path:['title-id'],alternatives:[{value:'Observed article',segments:['p3_s0']},{value:'Cited title',segments:['p9_s0']}]}
  const value={id:'work-value',recordId:'record',fieldId:'work',path:['records',0,'work'],
    selectionId:'11111111-1111-4111-8111-111111111111',schemaRevisionId:'22222222-2222-4222-8222-222222222222',
    node:{id:'work',name:'work',type:'object',children:[{id:'title-id',name:'title',type:'string'},{id:'year-id',name:'year',type:'integer'}]},
    modelValue:{title:null,year:1827},evidence:[],grounding:'ungrounded',processing:'saved',lineage:[],disagreement:[entry]}
  assert.deepEqual(durableValueSchema.parse(value),value)
  for(const invalid of [
    {...value,processing:'absent'}, {...value,disagreement:[]}, {...value,disagreement:null},
    {...value,modelValue:{title:'A',year:1827}}, {...value,disagreement:[entry,entry]},
    {...value,disagreement:[{...entry,path:['title']}]},
    {...value,disagreement:[{...entry,alternatives:[entry.alternatives[0]]}]},
    {...value,disagreement:[{...entry,alternatives:[entry.alternatives[0],{...entry.alternatives[1],segments:[]}]}]},
    {...value,disagreement:[{...entry,alternatives:[entry.alternatives[0],{...entry.alternatives[1],value:null}]}]},
    {...value,disagreement:[{...entry,alternatives:[entry.alternatives[0],{...entry.alternatives[1],verdict:'supported'}]}]},
    {...value,node:{...value.node,type:'array'},modelValue:[{title:null,year:1827}]},
  ]) assert.equal(durableValueSchema.safeParse(invalid).success,false,JSON.stringify(invalid))
  const years=JSON.parse('[{"value":9007199254740993,"segments":["p1_s0"]},{"value":9007199254740992,"segments":["p3_s0"]}]')
  assert.equal(durableValueSchema.safeParse({...value,modelValue:{title:'A',year:null},disagreement:[{path:['year-id'],alternatives:years}]}).success,true)
})

test('chosen readings are optional and only allowed on approvals', async()=> {
  const {durableCorrectionSchema}=await import('./durable-contract.js')
  const plain={expectedRevision:0,snapshotVersion:1,action:'APPROVED',evidence:[],included:true}
  const choices=[{path:['title-id'],value:'Cited title'}]
  assert.deepEqual(durableCorrectionSchema.parse(plain),plain)
  assert.deepEqual(durableCorrectionSchema.parse({...plain,choices}),{...plain,choices})
  assert.equal(durableCorrectionSchema.safeParse({...plain,choices:[{...choices[0],id:'a'}]}).success,false)
  for(const action of ['EDITED','REJECTED','PENDING'])
    assert.equal(durableCorrectionSchema.safeParse({...plain,action,choices}).success,false)
})

test('a planned record keeps the text it owns, its disjoint lines stay disjoint',()=> {
  const line=(segment:string,start:number,end:number)=>({segment,start,end})
  const records=plannedRecords([
    // A parent whose child was carved out of the same block keeps the hole; its next block is a separate range.
    {ordinal:0,scope:[line('p1_s0',0,10),line('p1_s0',11,20),line('p1_s0',41,50),line('p1_s1',0,8)]},
    {ordinal:1,scope:[line('p1_s0',21,30),line('p1_s0',31,40)]},
    // Unowned text remains excluded.
    {ordinal:2,scope:[line('p2_s0',0,5),line('p2_s0',30,35)]},
  ])
  assert.deepEqual(records,[
    {ordinal:0,segment:'p1_s0',page:1,ranges:[line('p1_s0',0,10),line('p1_s0',11,20),line('p1_s0',41,50),line('p1_s1',0,8)]},
    {ordinal:1,segment:'p1_s0',page:1,ranges:[line('p1_s0',21,30),line('p1_s0',31,40)]},
    {ordinal:2,segment:'p2_s0',page:2,ranges:[line('p2_s0',0,5),line('p2_s0',30,35)]},
  ])
})

test('a planned record whose scope is not its exact lines keeps its start alone',()=> {
  assert.deepEqual(plannedRecords([
    {ordinal:0,scope:[{segment:'p3_s9'}]},
    {ordinal:1,scope:[{segment:'p4_s0',start:0,end:4},{segment:'p4_s1',start:'0',end:4}]},
    {ordinal:2,scope:[{segment:'p5_s0',start:4,end:4}]},
    {ordinal:3,scope:{pages:[1,2]}},
    {ordinal:4,scope:[]},
  ]),[
    {ordinal:0,segment:'p3_s9',page:3},{ordinal:1,segment:'p4_s0',page:4},{ordinal:2,segment:'p5_s0',page:5},
    {ordinal:3,segment:null,page:null},{ordinal:4,segment:null,page:null},
  ])
})


test('record ranges exclude shared notes and keep a multi-page child in scope order', () => {
  const line = (segment: string, start: number, end: number) => ({ segment, start, end })
  const scopes = [
    [line('p1_s0', 0, 18), line('p1_s0', 56, 78), line('p3_s0', 20, 40)],
    [line('p2_s0', 0, 20), line('p3_s0', 0, 20)],
  ]
  assert.deepEqual(plannedRecords(scopes.map((scope, ordinal) => ({ scope, ordinal }))).map(record => record.ranges), scopes)
})

test('plannedRecords preserves segment, page, ranges, recordId and entryOrdinal across ordinary and v13 native scopes', () => {
  const line = (segment: string, start: number, end: number) => ({ segment, start, end })
  assert.deepEqual(plannedRecords([
    { ordinal: 0, scope: [line('p1_s0', 0, 14), line('p1_s1', 2, 10)], recordId: 'rid-0' },
    { ordinal: 1, scope: { ranges: [line('p1_s0', 0, 14), line('p1_s1', 2, 10)], row: 1 }, recordId: 'rid-1' },
    { ordinal: 2, scope: { ranges: [line('p2_s1', 5, 22)], row: 0 }, recordId: 'rid-2', entryOrdinal: 1 },
    { ordinal: 3, scope: { ranges: [{ segment: 'p3_s0' }], row: 0 } },
    { ordinal: 4, scope: { ranges: [], row: 0 } },
  ]), [
    { ordinal: 0, segment: 'p1_s0', page: 1, ranges: [line('p1_s0', 0, 14), line('p1_s1', 2, 10)], recordId: 'rid-0' },
    { ordinal: 1, segment: 'p1_s0', page: 1, ranges: [line('p1_s0', 0, 14), line('p1_s1', 2, 10)], recordId: 'rid-1' },
    { ordinal: 2, segment: 'p2_s1', page: 2, ranges: [line('p2_s1', 5, 22)], recordId: 'rid-2', entryOrdinal: 1 },
    { ordinal: 3, segment: 'p3_s0', page: 3 },
    { ordinal: 4, segment: null, page: null },
  ])
})

test('boxEvidenceSchema, anchor IDs, projection ordering, page segments, disagreements, and feedback context', () => {
  const boxed = {
    kind: 'box' as const,
    path: ['records', 0, 'total'],
    page: 3,
    boxes_pt: [[72, 104.5, 181, 116] as [number, number, number, number]],
    text: '123.45',
    source: 'pdf' as const,
    support: 'literal' as const,
  }
  const pageOnly = {
    kind: 'box' as const,
    path: ['records', 0, 'note'],
    page: 3,
    text: '',
    source: 'ocr' as const,
    support: 'supporting' as const,
  }
  assert.deepEqual(boxEvidenceSchema.parse(boxed), boxed)
  assert.deepEqual(boxEvidenceSchema.parse(pageOnly), pageOnly)
  assert.equal(boxEvidenceSchema.safeParse({ ...boxed, boxes_pt: [] }).success, false)
  assert.equal(boxEvidenceSchema.safeParse({ ...boxed, boxes_pt: Array.from({ length: 65 }, () => [1, 2, 3, 4]) }).success, false)
  assert.equal(boxEvidenceSchema.safeParse({ ...boxed, boxes_pt: [[10, 20, 10, 30]] }).success, false)

  const boxedAnchorId = evidenceAnchorIdOf(boxed)
  assert.equal(boxedAnchorId, 'b_p3_7200_10450_18100_11600')
  assert.equal(evidenceAnchorIdOf({ kind: 'box', page: 2, boxes_pt: [[10, 20.5, 50.25, 32.75], [10.125, 40, 72.125, 50]] }),
    'b_p2_1000_2050_5025_3275_1013_4000_7213_5000')
  assert.equal(evidenceAnchorIdOf(pageOnly), 'p3')

  const value = {
    id: 'total-val',
    recordId: 'rec-0',
    fieldId: 'total',
    path: ['records', 0, 'total'],
    selectionId: randomUUID(),
    schemaRevisionId: randomUUID(),
    node: { id: 'total', name: 'total', type: 'number' as const },
    modelValue: 123.45,
    evidence: [{ anchorId: boxedAnchorId, occurrenceIds: [`${boxedAnchorId}_0`], producer: boxed }],
    grounding: 'grounded' as const,
    processing: 'saved' as const,
    lineage: [],
  }
  assert.deepEqual(durableValueSchema.parse(value).evidence[0]?.producer, boxed)
  assert.equal(durableValueSchema.safeParse({ ...value, evidence: [{ ...value.evidence[0], anchorId: 'p3' }] }).success, false)
  assert.equal(durableValueSchema.safeParse({
    ...value,
    evidence: [{ ...value.evidence[0], producer: { ...boxed, path: ['records', 1, 'total'] } }],
  }).success, false)

  // Must match `kind === 'box'` BEFORE `'support' in producer` so no v3 `grounding` object is fabricated.
  const projected = projectEvidenceLink(boxed, boxedAnchorId)
  assert.deepEqual(projected, {
    resultPath: ['records', 0, 'total'],
    evidenceAnchorId: boxedAnchorId,
    page: 3,
    precision: 'segment',
    verbatim: true,
    valueBoxes: [{ x0: 72, y0: 104.5, x1: 181, y1: 116 }],
  })
  assert.equal('grounding' in projected, false)

  const projectedPageOnly = projectEvidenceLink(pageOnly, 'p3')
  assert.deepEqual(projectedPageOnly, {
    resultPath: ['records', 0, 'note'],
    evidenceAnchorId: 'p3',
    page: 3,
    precision: 'segment',
    verbatim: false,
  })

  assert.equal(segmentPage('p3'), 3)
  assert.equal(segmentPage('p0'), null)
  assert.equal(originPages(['p3', 'p4']), 'pp. 3–4')
  const disputed = durableValueSchema.parse({
    ...value,
    modelValue: null,
    grounding: 'ungrounded',
    evidence: [],
    disagreement: [{ path: [], alternatives: [{ value: 10, segments: ['p3'] }, { value: 12, segments: ['p4'] }] }],
  })
  assert.deepEqual(disputed.disagreement?.[0]?.alternatives.map(a => a.segments), [['p3'], ['p4']])
  assert.equal(durableValueSchema.safeParse({ ...value, modelValue: null }).success, false)
  const segProducer = {
    path: ['records', 0, 'total'] as (string | number)[],
    segment: 'p3_s0',
    page: 3,
    bbox_pt: null,
    verbatim: true,
    linked_by: 'verification' as const,
    support: 'literal' as const,
    item: null,
    spans: [{ segment: 'p3_s0', start: 0, end: 6 }],
    alternatives: [],
    precision: 'segment' as const,
    raw: '123.45',
  }
  const mixedEvidence = [...value.evidence, { anchorId: 'a_p3_s0', occurrenceIds: [], producer: segProducer }]
  assert.equal(durableValueSchema.safeParse({ ...value, evidence: mixedEvidence }).success, true)
  assert.equal(
    durableValueSchema.safeParse({ ...value, modelValue: null, evidence: mixedEvidence }).success,
    false,
  )

  assert.deepEqual(plannedRecords([{ ordinal: 2, scope: { page: 2, line: 5, row: 1 }, recordId: 'vr-2' }]), [
    { ordinal: 2, segment: null, page: 2, recordId: 'vr-2' },
  ])

  const stripped = stripDisplayEvidence(value.evidence)
  assert.equal('boxes_pt' in (stripped[0]?.producer as Record<string, unknown>), false)
  assert.deepEqual(stripped[0]?.producer, {
    kind: 'box', path: ['records', 0, 'total'], page: 3, text: '123.45', source: 'pdf', support: 'literal',
  })

  const emptyDoc = { evidence_index: { anchors: [] } } as unknown as ParsedDocument
  const ctx = correctionSourceContext(emptyDoc, 'fallback markdown', value, [{ anchorId: boxedAnchorId, occurrenceIds: [`${boxedAnchorId}_0`] }])
  assert.deepEqual(ctx.source, {
    scope: 'correction-anchors',
    excerpts: [{ anchorId: boxedAnchorId, occurrenceIds: [`${boxedAnchorId}_0`], text: '123.45' }],
  })
})
