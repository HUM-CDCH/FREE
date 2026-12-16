import { passesFilter, rowText, supportNote } from './reviewVocabulary'
import { expect, it } from 'vitest'
import type { ParsedDocument } from 'extraction/parsed-document'
import type { DurablePage, EvidenceLink } from 'extraction/durable-types'
import { decidedCells, durableRailModel, durableRailRow, statusLine, valueEvidenceLink, markValueId, ownsMark, partKey, reviewPriority, valueParts, type RetainedValue } from './durableRailModel'
import type { DurableState } from './durableExtractionApi'
import { assessmentNotes, checkReason, hasPriority, oneByOneQueue, rowReason } from './reviewQueue'
import { partState } from './partReview'

const value=(overrides:Partial<RetainedValue>={}):RetainedValue=>({
  id:'saved-value',recordId:'source-bound-record',fieldId:'flag',path:['records',0,'flag'],
  selectionId:'producing-selection',schemaRevisionId:'producing-schema',node:{id:'flag',name:'flag',type:'boolean'},
  modelValue:false,evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],
  correction:null,historicalCorrection:null,correctionCompatibility:'compatible',...overrides,
})

it('keeps unrelated records and corrections distinct when their display positions coincide',()=> {
  const values=[value(),value({id:'new-value',recordId:'new-record',selectionId:'new-selection',modelValue:true})]
  const model=durableRailModel({values} as DurablePage,null)
  expect(model.records.map(record=>record.key)).toEqual(['source-bound-record','new-record'])
  expect(model.records.flatMap(record=>record.rows.map(row=>row.key))).toEqual(['saved-value','new-value'])
  expect(model.counts.toCheck).toBe(2)
})

it('shows each record and the document fields in template order, not saved id order',()=> {
  const field=(id:string,name:string,recordId='record',extra:Partial<RetainedValue>={})=>value({id,recordId,fieldId:name,path:['records',0,name],node:{id:name,name,type:'string'},...extra})
  const values=[field('a','year'),field('b','removed'),field('c','site'),field('d','finds'),
    field('e','reporter','document',{node:{id:'reporter',name:'reporter',type:'string',valueSource:'document'}}),
    field('f','catalogue','document',{node:{id:'catalogue',name:'catalogue',type:'string',valueSource:'document'}})]
  const model=durableRailModel({values} as DurablePage,null,null,['catalogue','site','finds','year','reporter'])
  expect(model.records[0].rows.map(row=>row.name)).toEqual(['site','finds','year','removed'])
  expect(model.document.map(row=>row.name)).toEqual(['catalogue','reporter'])
})

it('reviews saved ungrounded and provisional whole typed values without inventing child decisions',()=> {
  const original={title:'Book',selected:false}
  const node={id:'work',name:'work',type:'object' as const,children:[{id:'title',name:'title',type:'string' as const},{id:'selected',name:'selected',type:'boolean' as const}]}
  const saved=value({fieldId:'work',node,modelValue:original,grounding:'provisional'})
  const row=durableRailRow(saved,null)
  expect(row.kind).toBe('to-check')
  expect(row.retained?.reviewable).toBe(true)
  expect(row.value).toEqual(original)
  expect(durableRailModel({values:[saved]} as DurablePage,null).records[0].rows).toHaveLength(1)
  expect(durableRailRow(value({processing:'unprocessed'}),null).retained?.reviewable).toBe(false)
})

it('keeps a rule link factual and a researcher correction independent of model Evidence',()=> {
  const saved=value({links:[{resultPath:['records',0,'flag'],evidenceAnchorId:'own-anchor',linkedBy:'lexical',verbatim:true}],
    correction:{revision:1,decision:{action:'EDITED',value:true,evidence:[],included:true}} as RetainedValue['correction']})
  const row=durableRailRow(saved,null)
  expect(row.value).toBe(true)
  expect(row.extracted).toBe(false)
  expect(row.kind).toBe('edited')
  expect(row.chip).toEqual({text:'no source',style:'neutral'})
  expect(row.link).toBeNull()
})

it('uses only the correction Evidence to locate an edited value',()=> {
  const evidence=[{anchorId:'corrected',occurrenceIds:['chosen']}]
  const saved=value({
    links:[{resultPath:['records',0,'flag'],evidenceAnchorId:'original',
      linkedBy:'lexical',verbatim:true}],
    correction:{revision:1,decision:{action:'EDITED',value:true,evidence,included:true}},
  })
  const row=durableRailRow(saved,null)
  expect(row.link).toEqual({resultPath:saved.path,evidenceAnchorId:'corrected',occurrenceIds:['chosen']})
  expect(row.chip).toEqual({text:'linked',style:'link'})
  const document = {evidence_index:{anchors:[{anchor_id:'corrected',kind:'text',producer_observations:[
    {occurrence_id:'earlier',page_number:1},{occurrence_id:'chosen',page_number:2},
  ]}]},content_stream:[]} as unknown as ParsedDocument
  expect(durableRailRow(saved,document).chip?.text).toBe('p.2')
})

it('checks a composite row using the leaf its Evidence links to', () => {
  const path = ['records', 0, 'rows']
  const saved = value({path, modelValue:[{active:true}],
    node:{id:'rows', name:'rows', type:'array', children:[{id:'active', name:'active', type:'boolean'}]},
    links:[{resultPath:[...path, 0, 'active'], evidenceAnchorId:'a', verbatim:false,
      grounding:{linkedBy:'lexical', support:'supporting', precision:'segment', alternatives:[], itemSpans:null,
        textSpans:[{segment:'p1_s0', start:0, end:12}], raw:'Active: true'} satisfies NonNullable<EvidenceLink['grounding']>}]})
  expect(durableRailRow(saved,null,valueParts(saved)[0]).doubt).toBeNull()
  expect(durableRailModel({values:[saved]} as DurablePage,null).counts.doubtful).toBe(0)
})

it('uses each boolean cell’s cited text for its review state, filter and queue priority', () => {
  const path = ['records', 0, 'flags']
  const first = [...path, 0, 'active'], second = [...path, 1, 'active']
  const saved = value({
    path, node: {id:'flags', name:'flags', type:'array', children:[{id:'active', name:'active', type:'boolean'}]},
    modelValue: [{active:true}, {active:true}],
    links: [
      {resultPath:first, evidenceAnchorId:'a', verbatim:false},
      {resultPath:second, evidenceAnchorId:'b', verbatim:false},
    ],
    check: {protocol:1, model:{}, judgments:[{path:first, status:'ok', label:0}]},
  })
  const document = {
    tables: [{table_id:'t', cells:[{cell_id:'1', text:'TRUE'}, {cell_id:'2', text:'No entry'}]}],
    evidence_index: {anchors: [
      {kind:'table_cell', anchor_id:'a', logical_table_id:'t', cell_id:'1', producer_observations:[]},
      {kind:'table_cell', anchor_id:'b', logical_table_id:'t', cell_id:'2', producer_observations:[]},
    ]},
  } as unknown as ParsedDocument
  const model = durableRailModel({values:[saved]} as DurablePage, document)
  const queue = oneByOneQueue(model)
  expect(valueParts(saved).map(part => partState(part, false, document))).toEqual(['unread', 'to-check'])
  expect(queue.map(item => item.row.resultPath)).toEqual([second, first])
  expect(queue.map(item => passesFilter(item.row, 'doubt'))).toEqual([true, false])
  expect(queue.map(item => checkReason(item.row))).toEqual(['Not an exact match', 'The source may not support it'])
})

it('non-verbatim Evidence determines the uncertain filter, count and queue',()=> {
  const values=[{id:'ordinary',verbatim:true},{id:'supporting',verbatim:false}]
    .map(({id,...diagnostic})=>value({id,fieldId:id,path:['records',0,id],node:{id,name:id,type:'string'},modelValue:'7.5',
      links:[{...diagnostic,resultPath:['records',0,id],evidenceAnchorId:'own-anchor'}]}))
  const model=durableRailModel({values} as DurablePage,null)
  const rows=model.records[0].rows
  expect(rows.map(row=>[row.key,row.reason])).toEqual([['ordinary',null],['supporting','Not an exact match']])
  expect(rows.map(row=>passesFilter(row,'doubt'))).toEqual([false,true])
  expect(model.counts.doubtful).toBe(1)
  expect(rows[0].chip?.style).toBe('link')
  expect(oneByOneQueue(model).map(row=>row.key)).toEqual(['supporting','ordinary'])
})

type Judgment=Extract<NonNullable<RetainedValue['check']>,{protocol:1}>['judgments'][number]
const check=(...judgments:Judgment[]):RetainedValue['check']=>({protocol:1,model:{model:'example/checker'},judgments})
const judgment=(path:(string|number)[],status:Judgment['status'],label:Judgment['label']=null):Judgment=>({path,status,label})

it('reads a value\'s review priority from its support check alone, and a part\'s from its own judgment',()=> {
  const title=['records',0,'work','title'],year=['records',0,'work','year'],place=['records',0,'work','place']
  expect(reviewPriority(undefined)).toBeNull()
  expect(reviewPriority(check(judgment(title,'ok',1),judgment(year,'ok',1)))).toBe('supported')
  expect(reviewPriority(check(judgment(title,'ok',1),judgment(year,'input_limit')))).toBe('to-verify')
  expect(reviewPriority(check(judgment(title,'no_evidence')))).toBe('to-verify')
  expect(reviewPriority(check(judgment(title,'unavailable')))).toBe('failed')
  const mixed=check(judgment(title,'ok',1),judgment(year,'no_evidence'),judgment(place,'ok',0))
  expect(reviewPriority(mixed)).toBe('unsupported')
  expect([title,year,place].map(path=>reviewPriority(mixed,path))).toEqual(['supported','to-verify','unsupported'])
  expect(reviewPriority(mixed,['records',0,'work','publisher'])).toBeNull()
})

it('ranks only the assessed scalar and distinguishes unanimous abstention from one unavailable technique', () => {
  const owner = value({node:{id:'v',name:'v',type:'array',itemType:'string'},path:['records',0,'v'],modelValue:['a','b','c','d']})
  const p = (index:number) => [...owner.path,index]
  owner.links = [0,1,2,3].map(index=>({resultPath:p(index),evidenceAnchorId:'anchor',verbatim:true}))
  owner.check = {protocol:2,judgments:[
    {path:p(0),technique:'token',status:'ok',label:1},{path:p(0),technique:'embedding',status:'unavailable',label:null},
    {path:p(1),technique:'token',status:'unavailable',label:null},{path:p(1),technique:'embedding',status:'unavailable',label:null},
    {path:p(2),technique:'token',status:'ok',label:0},{path:p(2),technique:'embedding',status:'ok',label:1},
  ]}
  const queue=oneByOneQueue(durableRailModel({values:[owner]} as DurablePage,null))
  expect(queue.map(item=>[item.row.value,checkReason(item.row)])).toEqual([
    ['b','No automatic signal available'],['c','Uncertain model reading'],['a',null],['d',null],
  ])
})

it.each([
  {status: 'ok', labels: [1], priority: 'supported'},
  {status: 'ok', labels: [0], priority: 'unsupported'},
  {status: 'ok', labels: [0, 1], priority: 'uncertain'},
  {status: 'unavailable', labels: [null], priority: 'failed'},
  {status: 'no_evidence', labels: [null], priority: 'to-verify'},
  {status: null, labels: [], priority: null},
] as const)('describes abstaining model and field checks with support priority $priority', ({status, labels, priority}) => {
  const saved = value()
  const path = saved.path
  saved.links = [{resultPath: path, evidenceAnchorId: 'anchor', verbatim: true}]
  saved.check = {protocol: 2, judgments: [
    {technique: 'token', path, status: 'unavailable', label: null},
    {technique: 'embedding', path, status: 'unavailable', label: null},
  ], support: status ? {protocol: 1, model: {}, judgments: labels.map(label => judgment(path, status, label))} : undefined}
  const row = durableRailRow(saved, null)
  expect(row.priority).toBe(priority)
  const text = status === 'ok' ? 'Model and field checks unavailable' : 'No automatic signal available'
  expect(assessmentNotes(row).map(note => note.text)).toEqual([text])
  expect(checkReason(row)).toBe(priority === 'unsupported' ? 'The source may not support it' : text)
})

it('reads opposite labels for one scalar as uncertain, never as unsupported, and no label as no verdict',()=> {
  const title=['records',0,'work','title'],year=['records',0,'work','year']
  const split=check(judgment(title,'ok',0),judgment(title,'ok',1),judgment(year,'ok',1))
  expect(reviewPriority(split,title)).toBe('uncertain')
  expect(reviewPriority(split)).toBe('uncertain')
  // Sibling scalars are judged apart: a 0 on one and a 1 on another is one unsupported scalar, not a disagreement.
  expect(reviewPriority(check(judgment(title,'ok',0),judgment(year,'ok',1)))).toBe('unsupported')
  expect(reviewPriority(check(judgment(title,'ok',0),judgment(title,'ok',1),judgment(year,'ok',0)))).toBe('unsupported')
  // A check that gave no label takes nothing from one that did, and is never a verdict against the value.
  expect(reviewPriority(check(judgment(title,'ok',1),judgment(title,'unavailable')),title)).toBe('supported')
  expect(reviewPriority(check(judgment(title,'ok',0),judgment(title,'input_limit')),title)).toBe('unsupported')
  expect(reviewPriority(check(judgment(title,'input_limit'),judgment(title,'unavailable')),title)).toBe('failed')
  expect(reviewPriority(check(judgment(title,'unavailable'),judgment(year,'ok',1)))).toBe('failed')
})

it('shows a support check on the extracted value only, never as an approval, and keeps its place after a decision',()=> {
  const path=['records',0,'flag'],node={id:'flag',name:'flag',type:'string' as const}
  const link={resultPath:path,evidenceAnchorId:'own-anchor',verbatim:true}
  const linked=(overrides:Partial<RetainedValue>)=>durableRailRow(value({node,modelValue:'x',links:[link],...overrides}),null)
  const unsupported=linked({check:check(judgment(path,'ok',0))})
  expect(unsupported.priority).toBe('unsupported')
  // The chip says where the source is; what a check said is the row's reason, with how far to trust it.
  expect(unsupported.chip).toEqual({text:'linked',style:'link'})
  expect(rowReason(unsupported)).toBe('The source may not support it · automatic check, often wrong')
  expect(supportNote(unsupported)?.text).toMatch(/often wrong/)
  const supported=linked({check:check(judgment(path,'ok',1))})
  expect(supported.priority).toBe('supported')
  expect(supported.chip).toEqual({text:'linked',style:'link'})
  expect(supportNote(supported)).toBeNull()
  const unlinked=durableRailRow(value({node,modelValue:'x',check:check(judgment(path,'no_evidence'))}),null)
  expect(unlinked.priority).toBe('to-verify')
  expect(unlinked.chip?.text).toBe('no source')
  expect(supportNote(unlinked)).toEqual({text:'Its support could not be checked automatically'})
  expect(rowReason(unlinked)).toBe('Source not found')
  const edited=linked({check:check(judgment(path,'ok',0)),
    correction:{revision:1,decision:{action:'EDITED',value:'y',evidence:[],included:true}} as RetainedValue['correction']})
  expect(edited.priority).toBe('unsupported')
  expect(edited.chip?.text).toBe('no source')
  expect(supportNote(edited)).toBeNull()
  const plain=linked({})
  expect(plain.priority).toBeNull()
  expect(plain.chip).toEqual({text:'linked',style:'link'})
})

it('orders the saved values of every record by their support checks, the document\'s fields with them',()=> {
  const field=(id:string,record:number,recordId:string,judged:RetainedValue['check'],extra:Partial<RetainedValue>={})=>value({id,recordId,fieldId:id,
    path:['records',record,id],node:{id,name:id,type:'string'},modelValue:'x',check:judged,links:[{resultPath:['records',record,id],evidenceAnchorId:id,verbatim:true}],...extra})
  const values=[field('a',0,'first',check(judgment(['records',0,'a'],'ok',1))),field('b',0,'first',check(judgment(['records',0,'b'],'no_evidence')),{links:[]}),
    field('c',1,'second',check(judgment(['records',1,'c'],'ok',0))),field('d',1,'second',undefined),
    field('e',0,'document',check(judgment(['records',0,'e'],'ok',0)),{node:{id:'e',name:'e',type:'string',valueSource:'document'}})]
  const model=durableRailModel({values} as DurablePage,null)
  expect(oneByOneQueue(model,false).map(item=>item.key)).toEqual(['e','a','b','c','d'])
  // Missing Evidence comes first; ordinary values keep document order regardless of a support verdict.
  expect(oneByOneQueue(model).map(item=>item.key)).toEqual(['b','e','c','a','d'])
})

it('queues by verdict alone: unsupported, then uncertain; a failed, unrun or absent check keeps its document place, each value under its own record',()=> {
  const at=(record:number,id:string)=>['records',record,id]
  const field=(id:string,record:number,judged:RetainedValue['check'])=>value({id:`${record}.${id}`,recordId:`record-${record}`,fieldId:id,
    path:at(record,id),node:{id,name:id,type:'string'},modelValue:'x',check:judged,links:[{resultPath:at(record,id),evidenceAnchorId:`${record}.${id}`,verbatim:true}]})
  // Both records name the same fields: a verdict belongs to the saved value it was given for.
  const values=[field('a',0,check(judgment(at(0,'a'),'unavailable'))),field('b',0,undefined),
    field('a',1,check(judgment(at(1,'a'),'ok',0),judgment(at(1,'a'),'ok',1))),field('b',1,check(judgment(at(1,'b'),'ok',0))),
    field('c',1,check(judgment(at(1,'c'),'input_limit')))]
  const model=durableRailModel({values} as DurablePage,null,null,['a','b','c'])
  const queued=(prioritize:boolean)=>oneByOneQueue(model,prioritize).map(item=>[item.key,item.record?.key,item.row.priority,item.row.link?.evidenceAnchorId])
  expect(queued(false).map(([key])=>key)).toEqual(['0.a','0.b','1.a','1.b','1.c'])
  expect(queued(true)).toEqual([
    ['1.b','record-1','unsupported','1.b'],['1.a','record-1','uncertain','1.a'],
    ['0.a','record-0','failed','0.a'],['0.b','record-0',null,'0.b'],['1.c','record-1','to-verify','1.c'],
  ])
  expect(model.records.flatMap(record=>record.rows.map(row=>row.chip?.text))).toEqual(
    ['linked','linked','linked','linked','linked'])
  // No checker ran at all: Review priority is the document order, and nothing is offered first.
  const unchecked=durableRailModel({values:values.map(each=>({...each,check:undefined}))} as DurablePage,null,null,['a','b','c'])
  expect(oneByOneQueue(unchecked).map(item=>item.key)).toEqual(queued(false).map(([key])=>key))
  expect(hasPriority(oneByOneQueue(unchecked))).toBe(false)
})

it('never moves a value in the review order when it is decided: the reason stays the extracted value\'s',()=> {
  const field=(id:string,verbatim:boolean,correction:RetainedValue['correction']=null)=>value({id,fieldId:id,path:['records',0,id],
    node:{id,name:id,type:'string'},modelValue:'x',links:[{resultPath:['records',0,id],evidenceAnchorId:id,verbatim}],correction})
  const decided=(action:string)=>({revision:1,decision:{action,value:'y',evidence:[],included:true}}) as RetainedValue['correction']
  const order=(b:RetainedValue['correction'],c:RetainedValue['correction'])=>
    oneByOneQueue(durableRailModel({values:[field('a',true),field('b',true,b),field('c',false,c)]} as DurablePage,null,null,['a','b','c']))
      .map(item=>[item.key,checkReason(item.row)])
  const extracted=[['c','Not an exact match'],['a',null],['b',null]]
  expect(order(null,null)).toEqual(extracted)
  // An edit shows its own Evidence (none here) and a rejection no doubt; neither is why the value was to be checked.
  for(const action of ['APPROVED','EDITED','REJECTED']) {
    expect(order(decided(action),null)).toEqual(extracted)
    expect(order(null,decided(action))).toEqual(extracted)
  }
  const edited=durableRailRow(field('b',true,decided('EDITED')),null)
  expect([edited.kind,edited.link,edited.chip?.text]).toEqual(['edited',null,'no source'])
})

it('preserves original cell reasons on edited or rejected composite values without exposing parts',()=> {
  const node={id:'items',name:'items',type:'array' as const,children:[{id:'name',name:'name',type:'string' as const},{id:'size',name:'size',type:'string' as const}]}
  const links=[
    {resultPath:['records',0,'items',0,'name'],evidenceAnchorId:'name-anchor',verbatim:false},
    {resultPath:['records',0,'items',0,'size'],evidenceAnchorId:'size-anchor',verbatim:true},
  ]
  const check={protocol:1 as const,model:{},judgments:[{path:['records',0,'items',0,'size'],status:'ok' as const,label:0 as const}]}
  for(const action of ['EDITED','REJECTED'] as const) {
    const saved=value({id:'t',fieldId:'items',path:['records',0,'items'],node,modelValue:[{name:'Cup',size:'Large'}],links,check,
      correction:{revision:1,decision:{action,...(action==='EDITED'?{value:[{name:'Bowl',size:'Large'}]}:{}),evidence:[],included:action==='EDITED'}} as RetainedValue['correction']})
    const [row]=durableRailModel({values:[saved]} as DurablePage,null).records[0]!.rows
    expect(row!.parts).toBeUndefined()
    expect(row!.partReasons).toEqual(['Not an exact match','The source may not support it'])
  }
})

it('shows a linked value saved while the run goes on as linked, not as still being checked',()=> {
  const row=durableRailRow(value({grounding:'provisional',node:{id:'flag',name:'flag',type:'string'},
    links:[{resultPath:['records',0,'flag'],evidenceAnchorId:'own-anchor',verbatim:true,grounding:{linkedBy:'verification'}}] as never}),null)
  expect(row.chip).toEqual({text:'linked',style:'link'})
})

it('marks a missing value as missing while the run goes on and after it, never as still being checked',()=> {
  for(const grounding of ['provisional','ungrounded'] as const) {
    const row=durableRailRow(value({modelValue:null,processing:'absent',grounding}),null)
    expect(row.kind).toBe('missing')
    expect(row.chip).toEqual({text:'missing',style:'neutral'})
    expect(row.evidence).toEqual({label:'No value',detail:'Nothing found in the document.'})
    expect(row.retained).toMatchObject({reviewable:false,fillable:true})
  }
})

it('shows a missing value the researcher filled in as edited, with no source unless they linked one',()=> {
  const correction={id:'c1',revision:1,decision:{action:'EDITED',value:true,evidence:[],included:false}} as unknown as RetainedValue['correction']
  const row=durableRailRow(value({modelValue:null,processing:'absent',correction}),null)
  expect(row.kind).toBe('edited')
  expect(row.value).toBe(true)
  expect(row.chip).toEqual({text:'no source',style:'neutral'})
  expect(row.evidence).toEqual({label:'Filled in by you',detail:'No source linked.'})
  expect(row.retained).toMatchObject({reviewable:false,fillable:true})
})

it('lists the records discovery found as queued or reading until their values are saved, nearest the start page first',()=> {
  const saved=value({path:['records',2,'flag']})
  const model=durableRailModel({values:[saved]} as DurablePage,null,{records:[{ordinal:0,page:1},{ordinal:1,page:4},{ordinal:2,page:5}],
    reading:new Set([1]),fields:['flag','note'],startPage:5})
  expect(model.records.map(record=>[record.label,record.state])).toEqual([['Record 3','finished'],['Record 2','reading'],['Record 1','queued']])
  expect(model.records[1]!.rows.map(row=>[row.name,row.kind])).toEqual([['flag','reading'],['note','reading']])
  expect(model.records[2]!.rows).toEqual([])
  expect(model.counts).toMatchObject({toCheck:1,required:1,notReviewable:0})
})

it('shows what a record\'s call has written so far in its placeholders, never as saved values',()=> {
  const model=durableRailModel({values:[]} as unknown as DurablePage,null,{records:[{ordinal:0,page:1},{ordinal:1,page:2}],
    reading:new Set([0,1]),fields:['flag','note'],startPage:null,
    preview:[{capture:'a',record:1,values:{flag:'yes',note:'Fir'},open:[['note']]}]})
  expect(model.records[0]!.rows.map(row=>[row.kind,row.value,row.chip])).toEqual([['reading',null,null],['reading',null,null]])
  expect(model.records[1]!.rows.map(row=>[row.kind,row.value,row.chip?.text])).toEqual([['reading','yes',undefined],['reading','Fir','writing']])
  expect(model.counts).toMatchObject({toCheck:0,required:0})
})

it('keeps disagreements to check with their readings, and shows a chosen reading as approved',()=> {
  const saved=value({modelValue:null,disagreement:[{path:[],alternatives:[{value:false,segments:['p3_s0']},{value:true,segments:['p3_s0']}]}]})
  const row=durableRailRow(saved,null)
  expect(row.kind).toBe('to-check')
  expect(row.chip?.text).toBe('different readings')
  expect(row.disagreement).toEqual([{part:'',path:[],alternatives:[{value:false,pages:'p. 3'},{value:true,pages:'p. 3'}]}])
  expect(rowText(row)).toBe('false or true')
  const approved={...saved,correction:{decision:{action:'APPROVED',value:false,choices:[{path:[],value:false}]}} as RetainedValue['correction']}
  const chosen=durableRailRow(approved,null)
  expect(chosen.kind).toBe('approved')
  expect(chosen.value).toBe(false)
  expect(durableRailModel({values:[approved]} as DurablePage,null).counts).toMatchObject({toCheck:0,approved:1,required:1})
  expect(rowText(durableRailRow({...saved,correction:{decision:{action:'REJECTED'}} as RetainedValue['correction']},null))).toBe('false or true')
})

it('names each scalar part of a composite value with its own link, and keys it back to its value',()=> {
  const node={id:'skelet',name:'skelet',type:'object' as const,children:[{id:'art',name:'art',type:'string' as const},
    {id:'dele',name:'dele',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const},{id:'note',name:'note',type:'string' as const}]}]}
  const cell={evidenceAnchorId:'a_p1_s2_r1_c1',resultPath:['records',0,'skelet','dele',0,'note'],precision:'cell'} as unknown as RetainedValue['links'][number]
  const saved=value({id:'v1',fieldId:'skelet',path:['records',0,'skelet'],node,modelValue:{art:'Human',dele:[{nr:'1',note:'Tooth'}]},links:[cell]})
  const parts=valueParts(saved)
  expect(parts.map(part=>[part.name,part.value,part.link])).toEqual([['skelet › art','Human',null],
    ['skelet › dele › #1 › nr','1',null],['skelet › dele › #1 › note','Tooth',cell]])
  const key=parts[2]!.key
  expect(markValueId(key)).toBe('v1')
  expect([ownsMark('v1',key),ownsMark('v1','v10'),ownsMark(key,'v1')]).toEqual([true,false,false])
  // A part's row is that part's Evidence; the decision stays the whole value's.
  expect(durableRailRow(saved,null,parts[0]).chip?.text).toBe('no source')
  expect(durableRailRow(saved,null,parts[2]).link).toBe(cell)
  expect(valueParts(value())).toEqual([])
})

it('builds a large table\'s cell rows without searching its links, judgments or anchors again for each cell',()=> {
  const columns=['a','b','c','d','e'],rows=400,cells=rows*columns.length
  const reads={links:0,judgments:0,anchors:0,cells:0}
  const counted=<T extends object>(target:T,field:string,of:keyof typeof reads)=>new Proxy(target,{get:(from,key,receiver)=>{
    if(key===field)reads[of]++
    return Reflect.get(from,key,receiver)
  }})
  const paths=Array.from({length:rows},(_,row)=>columns.map(column=>['records',0,'table',row,column])).flat()
  const anchor=(index:number)=>`a_p${index}`
  const node={id:'table',name:'table',type:'array' as const,children:columns.map(name=>({id:name,name,type:name==='a'?'boolean' as const:'string' as const}))}
  const saved=value({id:'t',fieldId:'table',path:['records',0,'table'],node,
    modelValue:Array.from({length:rows},(_,row)=>Object.fromEntries(columns.map(column=>[column,column==='a'?true:`${column}${row}`]))),
    links:paths.map((resultPath,index)=>counted({evidenceAnchorId:anchor(index),resultPath,verbatim:resultPath.at(-1)!=='a'},'resultPath','links')) as never,
    check:{protocol:1,model:{},judgments:paths.map((path,index)=>counted({path,status:'ok' as const,label:index===cells-1?0 as const:1 as const},'path','judgments'))}})
  const document={
    evidence_index:{anchors:paths.map((_,index)=>counted({kind:'table_cell',anchor_id:anchor(index),
      logical_table_id:'table',cell_id:String(index),producer_observations:[{page_number:index+1}]},'anchor_id','anchors'))},
    tables:[{table_id:'table',cells:paths.map((_,index)=>counted({cell_id:String(index),text:'true'},'cell_id','cells'))}],
  }
  const parts=durableRailModel({values:[saved]} as DurablePage,document as never).records[0]!.rows[0]!.parts!
  expect(parts).toHaveLength(cells)
  expect(parts.every(part=>!part.doubt)).toBe(true)
  expect(parts.map(part=>[part.link?.evidenceAnchorId,part.page,part.priority])).toEqual(
    paths.map((_,index)=>[anchor(index),index+1,index===cells-1?'unsupported':'supported']))
  // One pass indexes each list; a search per cell would read each cells × cells / 2 times.
  for(const count of Object.values(reads))expect(count).toBeLessThanOrEqual(2*cells)
})

it('shows a single-pass list leaf code located as rule-linked, and an uncited leaf beside it as without Evidence',()=> {
  const node={id:'finds',name:'finds',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const},{id:'note',name:'note',type:'string' as const}]}
  const located={evidenceAnchorId:'a_p1_s2',resultPath:['records',0,'finds',0,'nr'],verbatim:true,
    grounding:{linkedBy:'lexical',support:'literal',textSpans:[],alternatives:[],precision:'segment',raw:'x1',itemSpans:null}} as unknown as RetainedValue['links'][number]
  const saved=value({id:'v1',fieldId:'finds',path:['records',0,'finds'],node,modelValue:[{nr:'x1',note:'Bowl'}],links:[located]})
  const [nr,note]=valueParts(saved)
  expect(durableRailRow(saved,null,nr).chip).toEqual({text:'linked',style:'rule'})
  expect(durableRailRow(saved,null,note).chip?.text).toBe('no source')
})

it('shows a cell edit as that cell decided with the researcher\'s value, every other cell keeping its link',()=> {
  const node={id:'finds',name:'finds',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const},{id:'note',name:'note',type:'string' as const}]}
  const link=(...path:(string|number)[])=>({evidenceAnchorId:'a_p1_s1',resultPath:['records',0,'finds',...path],precision:'cell'}) as unknown as RetainedValue['links'][number]
  const path=['records',0,'finds']
  const saved=value({id:'v1',fieldId:'finds',path,node,modelValue:[{nr:'x1',note:'Bowl'},{nr:'x1',note:'Bowl'}],
    links:[link(0,'nr'),link(0,'note'),link(1,'nr'),link(1,'note')],
    approvedCells:[[...path,1,'nr']],editedCells:[{path:[...path,0,'note'],value:'Cup'}]} as Partial<RetainedValue>)
  // Equal rows stay apart: the edit names its cell by its path.
  expect(valueParts(saved).map(part=>[part.name,part.value,part.link!==null,part.approved,part.edited??false,part.extracted])).toEqual([
    ['finds › #1 › nr','x1',true,false,false,undefined],['finds › #1 › note','Cup',false,true,true,'Bowl'],
    ['finds › #2 › nr','x1',true,true,false,undefined],['finds › #2 › note','Bowl',true,false,false,undefined]])
  expect(durableRailModel({values:[saved]} as unknown as DurablePage,null).records[0]!.rows[0]!.parts!.map(row=>[row.kind,row.value,row.extracted]))
    .toEqual([['to-check','x1','x1'],['edited','Cup','Bowl'],['approved','x1','x1'],['to-check','Bowl','Bowl']])
  expect([...decidedCells(saved)]).toEqual([partKey('v1',[...path,1,'nr']),partKey('v1',[...path,0,'note'])])
  // What Check first learns from the edit is the extracted cell's reason: its inexact link, not a missing one.
  const inexact=value({...saved,links:[{...link(0,'note'),verbatim:false} as RetainedValue['links'][number]]})
  const edited=valueParts(inexact).find(part=>part.edited)!
  expect([edited.link,durableRailRow(inexact,null,edited).reason]).toEqual([null,'Not an exact match'])
  // A reading chosen beside the edit leaves every unchanged cell its link too.
  const chosen=value({...saved,correction:{revision:2,decision:{action:'APPROVED',included:false,evidence:[],choices:[{path:['x'],value:1}],
    value:[{nr:'x1',note:'Bowl'},{nr:'x1',note:'Bowl'}]}}} as Partial<RetainedValue>)
  expect(valueParts(chosen).map(part=>part.link!==null)).toEqual([true,false,true,true])
  // The value's own Evidence is never the passage of a cell the researcher edited.
  const only=value({...saved,links:[link(0,'note')]})
  expect([valueEvidenceLink(only),valueEvidenceLink(saved)?.resultPath]).toEqual([null,[...path,0,'nr']])
  const unlinked=value({...saved,links:[]})
  expect(durableRailRow(unlinked,null,valueParts(unlinked).find(part=>part.edited)).reason).toBe('Source not found')
})

it('links an edited value\'s parts only where the model read the same item at the same path',()=> {
  const node={id:'skelet',name:'skelet',type:'object' as const,children:[{id:'art',name:'art',type:'string' as const},
    {id:'dele',name:'dele',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const},{id:'note',name:'note',type:'string' as const}]}]}
  const link=(...path:(string|number)[])=>({evidenceAnchorId:'a_p1_s1',resultPath:['records',0,'skelet',...path],precision:'cell'}) as unknown as RetainedValue['links'][number]
  const links=[link('art'),link('dele',0,'nr'),link('dele',0,'note'),link('dele',1,'nr'),link('dele',1,'note')]
  const linked=(edit:unknown)=>valueParts(value({id:'v1',fieldId:'skelet',path:['records',0,'skelet'],node,links,
    modelValue:{art:'Human',dele:[{nr:'1',note:'Tooth'},{nr:'2',note:'Tooth'}]},
    correction:{revision:1,decision:{action:'EDITED',value:edit,included:true,evidence:[]}}} as Partial<RetainedValue>))
    .map(part=>[part.name,part.value,part.link!==null])
  // Dropping the first row: row #1 is the model's second, though its note reads the same.
  expect(linked({art:'Human',dele:[{nr:'2',note:'Tooth'}]})).toEqual([['skelet › art','Human',true],
    ['skelet › dele › #1 › nr','2',false],['skelet › dele › #1 › note','Tooth',false]])
  // Inserting a row first: no row sits where the model read it.
  expect(linked({art:'Human',dele:[{nr:'0',note:'Tooth'},{nr:'1',note:'Tooth'},{nr:'2',note:'Tooth'}]}).filter(([,,kept])=>kept))
    .toEqual([['skelet › art','Human',true]])
  // An edited cell and art: their rows and art lose their links; an unchanged row keeps them, whatever its keys' order.
  expect(linked({art:'Animal',dele:[{note:'Tooth',nr:'1'},{nr:'2',note:'Molar'}]}).filter(([,,kept])=>kept))
    .toEqual([['skelet › dele › #1 › nr','1',true],['skelet › dele › #1 › note','Tooth',true]])
})

it('lights a value\'s correction Evidence with the value and with each of its parts, never another value\'s',()=> {
  const part=partKey('v1',['records',0,'skelet','art'])
  expect([ownsMark('v1','v1#correction'),ownsMark(part,'v1#correction'),ownsMark(part,'v1'),ownsMark(partKey('v10',[]),'v1#correction')])
    .toEqual([true,true,false,false])
})

it('never lends an edited list item another item\'s passage: equal items, inserts, drops and reorders lose theirs',()=> {
  // Each model item has its own passage, named by its model index.
  const notes={id:'notes',name:'notes',type:'array' as const,itemType:'string' as const}
  const passages=(model:unknown,edit?:unknown,node:RetainedValue['node']=notes)=>{
    const read=(at:unknown,path:(string|number)[]):(string|number)[][]=>Array.isArray(at)?at.flatMap((item,index)=>read(item,[...path,index]))
      :at&&typeof at==='object'?Object.entries(at).flatMap(([name,child])=>read(child,[...path,name])):[path]
    const links=read(model,[]).map(path=>({evidenceAnchorId:`p:${path.join('.')}`,resultPath:['records',0,node.name,...path],precision:'cell'}) as unknown as RetainedValue['links'][number])
    return valueParts(value({id:'v1',fieldId:node.name,path:['records',0,node.name],node,links,modelValue:model,
      correction:edit===undefined?null:{revision:1,decision:{action:'EDITED',value:edit,included:true,evidence:[]}}} as Partial<RetainedValue>))
      .map(part=>[part.value,part.link?.evidenceAnchorId??null])
  }
  // Unchanged, each equal item keeps its own passage, edited or not.
  expect(passages(['A','A'])).toEqual([['A','p:0'],['A','p:1']])
  expect(passages(['A','A'],['A','A'])).toEqual([['A','p:0'],['A','p:1']])
  // Dropping one of two equal items: the one left may be either.
  expect(passages(['A','A'],['A'])).toEqual([['A',null]])
  // Inserting or dropping an item: no index names the model's item any more.
  expect(passages(['A','B'],['X','A','B'])).toEqual([['X',null],['A',null],['B',null]])
  expect(passages(['A','B','C'],['A','C'])).toEqual([['A',null],['C',null]])
  // Reordering: an item left alone keeps its passage, unless an equal item could have taken its place.
  expect(passages(['A','B','C'],['B','A','C'])).toEqual([['B',null],['A',null],['C','p:2']])
  expect(passages(['A','A','B'],['A','B','A'])).toEqual([['A',null],['B',null],['A',null]])
  // Editing an item into a copy of another: neither is surely the model's.
  expect(passages(['A','B'],['A','A'])).toEqual([['A',null],['A',null]])
  // A nested list follows its row; an unchanged row elsewhere keeps its nested passages.
  const rows={id:'dele',name:'dele',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const},notes]}
  const model=[{nr:'1',notes:['A','A']},{nr:'2',notes:['B']}]
  expect(passages(model,[{nr:'1',notes:['A']},{nr:'2',notes:['B']}],rows)).toEqual([['1',null],['A',null],['2','p:1.nr'],['B','p:1.notes.0']])
  expect(passages(model,[{nr:'1',notes:['A','A']},{nr:'2',notes:['B']}],rows)).toEqual([['1','p:0.nr'],['A','p:0.notes.0'],['A','p:0.notes.1'],['2','p:1.nr'],['B','p:1.notes.0']])
})

it('joins adopted records by canonical recordId, never misattributes retained pages, and keeps denominator accurate (R6-10)',()=> {
  const retained=value({id:'v1',recordId:'rec-page-1',path:['records',0,'site'],node:{id:'site',name:'site',type:'string'},modelValue:'North'})
  const reread=value({id:'v2',recordId:'rec-page-2',path:['records',1,'site'],node:{id:'site',name:'site',type:'string'},modelValue:'South'})
  // Even if an incomplete plan lists ONLY the reprocessed page-2 record at ordinal 0, recordId joining never
  // assigns page 2 to retained Record 1, assigns page 2 to Record 2, and reports 2 of 2 (never 2 of 1).
  const incompleteRecords=[{ordinal:0,page:2,recordId:'rec-page-2'}]
  const partialModel=durableRailModel({values:[retained,reread]} as DurablePage,null,{
    records:incompleteRecords,reading:new Set(),fields:['site'],startPage:null,
  })
  expect(partialModel.records.map(r=>[r.label,r.page,r.state])).toEqual([['Record 1',null,'finished'],['Record 2',2,'finished']])
  const incompleteStatus=statusLine({status:'PAUSED',recordsFinal:true,records:incompleteRecords} as unknown as DurableState,partialModel,false,false)
  expect(incompleteStatus.rest).toBe('· 2 of 2 records read')
  // With reconciled planned records (including retained historical page 1 + reprocessed page 2):
  const reconciledRecords=[{ordinal:0,page:1,recordId:'rec-page-1'},{ordinal:1,page:2,recordId:'rec-page-2'}]
  const reconciledModel=durableRailModel({values:[retained,reread]} as DurablePage,null,{
    records:reconciledRecords,reading:new Set(),fields:['site'],startPage:null,
  })
  expect(reconciledModel.records.map(r=>[r.label,r.page,r.state])).toEqual([['Record 1',1,'finished'],['Record 2',2,'finished']])
  const runningStatus=statusLine({status:'RUNNING',recordsFinal:true,records:reconciledRecords} as unknown as DurableState,reconciledModel,false,false)
  expect(runningStatus.rest).toBe('· 2 of 2')
  // Live multi-row native / adoption: entryOrdinal separates discovery entry reading index from visible snapshot ordinal.
  const liveModel=durableRailModel({values:[retained]} as DurablePage,null,{
    records:[{ordinal:0,page:1,recordId:'rec-page-1'},{ordinal:1,page:2,recordId:'rec-page-2',entryOrdinal:0}],
    reading:new Set([0]),fields:['site'],startPage:null,
    preview:[{capture:'c0',record:0,values:{site:'Sou'},open:[['site']]}],
  })
  expect(liveModel.records.map(r=>[r.label,r.page,r.state])).toEqual([['Record 1',1,'finished'],['Record 2',2,'reading']])
  expect(liveModel.records[1]!.rows[0]!.value).toBe('Sou')
})

it('assigns ordinary live adoption previews and reading state using active discovery entryOrdinal (R7-11)',()=> {
  const retained=value({id:'v1',recordId:'rec-page-1',path:['records',0,'site'],node:{id:'site',name:'site',type:'string'},modelValue:'P1 KEEP'})
  const records=[
    {ordinal:0,page:1,recordId:'rec-page-1'},
    {ordinal:1,page:2,recordId:'rec-page-2',entryOrdinal:0},
    {ordinal:2,page:3,recordId:'rec-page-3',entryOrdinal:1},
  ]
  const readingEntry1=durableRailModel({values:[retained]} as DurablePage,null,{
    records,reading:new Set([1]),fields:['site'],startPage:null,
    preview:[{capture:'c1',record:1,values:{site:'P3 SOUTH'},open:[['site']]}],
  })
  expect(readingEntry1.records.map(r=>[r.label,r.page,r.state])).toEqual([
    ['Record 1',1,'finished'],['Record 2',2,'queued'],['Record 3',3,'reading'],
  ])
  expect(readingEntry1.records[2]!.rows[0]!.value).toBe('P3 SOUTH')
  const readingEntry0=durableRailModel({values:[retained]} as DurablePage,null,{
    records,reading:new Set([0]),fields:['site'],startPage:null,
    preview:[{capture:'c0',record:0,values:{site:'P2 MID'},open:[['site']]}],
  })
  expect(readingEntry0.records.map(r=>[r.label,r.page,r.state])).toEqual([
    ['Record 1',1,'finished'],['Record 2',2,'reading'],['Record 3',3,'queued'],
  ])
  expect(readingEntry0.records[1]!.rows[0]!.value).toBe('P2 MID')
})

it('shows active reprocessing state, live preview alongside retained values, and accurate progress (R8-07)',()=> {
  const page1=value({id:'v1',recordId:'rec-page-1',path:['records',0,'title'],node:{id:'title',name:'title',type:'string'},modelValue:'Page 1'})
  const page2=value({id:'v2',recordId:'rec-page-2',path:['records',1,'title'],node:{id:'title',name:'title',type:'string'},modelValue:'Page 2'})
  const records=[
    {ordinal:0,page:1,recordId:'rec-page-1'},
    {ordinal:1,page:2,recordId:'rec-page-2',entryOrdinal:0},
  ]
  const model=durableRailModel({values:[page1,page2]} as DurablePage,null,{
    records,reading:new Set([0]),fields:['title'],startPage:null,
    preview:[{capture:'c0',record:0,values:{title:'P2 MID'},open:[['title']]}],
  })
  // Inactive retained Record 1 stays finished; actively reprocessed Record 2 enters reading with live preview alongside its retained value!
  expect(model.records.map(r=>[r.label,r.page,r.state])).toEqual([
    ['Record 1',1,'finished'],
    ['Record 2',2,'reading'],
  ])
  expect(model.records[0]!.rows.map(r=>[r.kind,r.value])).toEqual([['to-check','Page 1']])
  expect(model.records[1]!.rows.map(r=>[r.kind,r.value])).toEqual([['to-check','Page 2'],['reading','P2 MID']])
  // R9-08 & R10-08: Live 'reading' previews and filled-in missing values must match passesFilter(row, 'notrev')
  // exactly across saved, absent, unprocessed, and filled-in states while preserving counts.required.
  const allRows=[...model.document,...model.records.flatMap(r=>r.rows)]
  expect(model.counts.notReviewable).toBe(0)
  expect(model.counts.notReviewable).toBe(allRows.filter(r=>passesFilter(r,'notrev')).length)
  // Retained decidable values on an actively reading record stay in oneByOneQueue while live 'reading' previews do not.
  expect(oneByOneQueue(model,false).map(item=>item.key)).toEqual(['v1','v2'])
  // Progress reports 1 of 2 (NOT 2 of 2) while Record 2 is actively reading.
  const status=statusLine({status:'RUNNING',recordsFinal:true,records} as unknown as DurableState,model,false,false)
  expect(status.rest).toBe('· 1 of 2')
})

it('keeps counts.notReviewable identical to passesFilter(notrev) across saved, absent, unprocessed, and filled-in states with live previews (R10-08)',()=> {
  const filledCorrection={id:'c-fill',revision:1,decision:{action:'EDITED',value:'Manual',evidence:[],included:false}} as unknown as RetainedValue['correction']
  const cases:[string,RetainedValue,number,number][]=[
    ['saved',value({id:'v-s',recordId:'rec-1',path:['records',0,'title'],node:{id:'t',name:'title',type:'string'},modelValue:'Saved',processing:'saved'}),0,1],
    ['absent',value({id:'v-a',recordId:'rec-1',path:['records',0,'title'],node:{id:'t',name:'title',type:'string'},modelValue:null,processing:'absent'}),1,0],
    ['unprocessed',value({id:'v-u',recordId:'rec-1',path:['records',0,'title'],node:{id:'t',name:'title',type:'string'},modelValue:null,processing:'unprocessed'}),1,0],
    ['filled-in',value({id:'v-f',recordId:'rec-1',path:['records',0,'title'],node:{id:'t',name:'title',type:'string'},modelValue:null,processing:'absent',correction:filledCorrection}),0,0],
  ]
  for(const [,retainedVal,expectedNotRev,expectedRequired] of cases) {
    const model=durableRailModel({values:[retainedVal]} as DurablePage,null,{
      records:[{ordinal:0,page:1,recordId:'rec-1',entryOrdinal:0}],
      reading:new Set([0]),fields:['title'],startPage:null,
      preview:[{capture:'c0',record:0,values:{title:'Live'},open:[['title']]}],
    })
    const rows=[...model.document,...model.records.flatMap(r=>r.rows)]
    expect(model.counts.notReviewable).toBe(expectedNotRev)
    expect(model.counts.notReviewable).toBe(rows.filter(r=>passesFilter(r,'notrev')).length)
    expect(model.counts.required).toBe(expectedRequired)
  }
})

it('omits retired native-empty-reconciled placeholders from finished rail records and counts (R12-04)',()=> {
  const values=[
    value({id:'v0',recordId:'r0',fieldId:'s',path:['records',0,'site'],node:{id:'s',name:'site',type:'string'},modelValue:'Lake-A',processing:'saved'}),
    value({id:'v1',recordId:'r1',fieldId:'s',path:['records',1,'site'],node:{id:'s',name:'site',type:'string'},modelValue:'Lake-B',processing:'saved'}),
    value({id:'v2',recordId:'r2',fieldId:'s',path:['records',2,'site'],node:{id:'s',name:'site',type:'string'},modelValue:null,processing:'absent',lineage:['native-empty-reconciled']}),
  ]
  const model=durableRailModel({values} as DurablePage,null,{
    records:[{ordinal:0,page:1,recordId:'r0'},{ordinal:1,page:1,recordId:'r1'}],
    reading:new Set(),fields:['site'],startPage:null,
  })
  expect(model.records.map(r=>r.key)).toEqual(['r0','r1'])
  expect(model.counts.notReviewable).toBe(0)
  expect(model.counts.required).toBe(2)
})
