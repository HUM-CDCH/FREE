import assert from 'node:assert/strict'
import { test } from 'node:test'
import { savedRevision } from 'db/review-values'
import { RETIRED_NATIVE_PLACEHOLDER } from './value-disagreement.js'
import { adaptedCorrection, correctionSourceContext, correctionValueFits, fieldMeaning, modelDigest, resolvedValue } from './durable-feedback.js'
import type { SchemaNode } from './schema.js'
import sourceFixture from '../../../apps/studio/src/assets/parsed_document.v2.json' with {type:'json'}
import { decodeParsedDocument } from './parsed-document.js'
import { durableCellApprovalSchema, durableCorrectionSchema, durableValueSchema, type DurableValue } from './durable-contract.js'
import {
  cellDecision, committedVersion, feedbackCompatibility, historyReading, historyRevisions, projectReviewPage,
  reviewCandidate, reviewComplete, reviewPageWindow, valueDecision, valueHistoryWindow,
} from './durable-review.js'

const text: SchemaNode = { id:'field-1', name:'title', type:'string', description:'A work title' }
const source=decodeParsedDocument(sourceFixture)
const tableSource=structuredClone(source)
const bbox={x0:36,y0:60,x1:100,y1:80}
tableSource.content_stream.push({kind:'table',block_id:'table-block',table_id:'table',page_number:1,parser:'fixture',bbox,markdown_span:null})
tableSource.pages[0].ordered_content.push('table-block')
tableSource.tables.push({table_id:'table',rows:1,cols:1,continuation:'page_local',
  parser_attribution:{content_parser:{parser:'fixture',version:null},structure_parser:{parser:'fixture',version:null},geometry_parser:null},
  spans:[{page_number:1,producer_table_ref:null,page_local_row_start:0,page_local_row_end:0,page_local_col_count:1}],
  cells:[{cell_id:'cell',row:0,column:0,text:'Original table phrase',role:null,rowspan:1,colspan:1,bbox,evidence_anchor_id:'table-anchor'}]})
tableSource.evidence_index.anchors.push({kind:'table_cell',anchor_id:'table-anchor',content_sha256:source.document.content_sha256,
  preprocess_id:source.preprocessing.preprocess_id,logical_table_id:'table',cell_id:'cell',canonical_row:0,canonical_column:0,
  producer_observations:[{occurrence_id:'table-occurrence',page_number:1,producer_ref:null,row_offset:0,column_offset:0,row_span:1,column_span:1,bbox}]})
decodeParsedDocument(tableSource)
const saved=durableValueSchema.parse({id:'v',recordId:'record',fieldId:text.id,path:[text.name],
  selectionId:'11111111-1111-4111-8111-111111111111',schemaRevisionId:'22222222-2222-4222-8222-222222222222',
  node:text,modelValue:'Original interpretation',evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]})
for(const kind of ['text','table_cell'] as const) {
  test(`correction guidance retains canonical ${kind} text and explicit occurrence links`,()=> {
    const document=kind==='table_cell'?tableSource:source
    const anchor=document.evidence_index.anchors.find(each=>each.kind===kind)!
    assert.ok(anchor)
    const links=[{anchorId:anchor.anchor_id,occurrenceIds:[anchor.producer_observations[0].occurrence_id]}]
    const context=correctionSourceContext(document,'Full source',saved,links)
    assert.deepEqual(context.correctionEvidence,links)
    assert.deepEqual(context.modelEvidence,[])
    assert.equal(context.modelGrounding,'ungrounded')
    assert.equal(context.source.scope,'correction-anchors')
    const expected=anchor.kind==='table_cell'?document.tables.find(table=>table.table_id===anchor.logical_table_id)!.cells.find(cell=>cell.cell_id===anchor.cell_id)!.text
      :document.content_stream.find(block=>block.block_id===anchor.block_id)!
    assert.equal(context.source.excerpts?.[0].text,typeof expected==='string'?expected:'text' in expected?expected.text:'')
  })
}
test('an ungrounded correction retains the entire source without manufacturing linked Evidence',()=> {
  const markdown='Source example without a locatable model anchor\n'+'x'.repeat(100000)
  const context=correctionSourceContext(source,markdown,saved,[])
  assert.deepEqual(context.source,{scope:'document',text:markdown})
  assert.deepEqual(context.correctionEvidence,[])
})
test('model-anchor context remains separate from optional researcher Evidence',()=> {
  const anchor=source.evidence_index.anchors[0]
  const modelEvidence=[{anchorId:anchor.anchor_id,occurrenceIds:[],producer:{path:['records',0,'title'],segment:'p1_s0',page:1,bbox_pt:[1,2,3,4] as [number,number,number,number],verbatim:true,linked_by:'lexical' as const}}]
  const context=correctionSourceContext(source,'Full source',{...saved,evidence:modelEvidence},[])
  assert.equal(context.source.scope,'model-anchors')
  assert.equal(context.source.excerpts?.[0].text,'Unit 7')
  assert.deepEqual(context.modelEvidence,modelEvidence)
  assert.deepEqual(context.correctionEvidence,[])
  assert.equal(context.modelGrounding,'ungrounded')
})
test('an Article link\'s location never reaches correction guidance: its bytes match the unlocated link\'s',()=> {
  const anchor=source.evidence_index.anchors[0]
  const producer={path:['records',0,'title'],segment:'p1_s0',page:1,bbox_pt:null,verbatim:true,linked_by:'model' as const}
  const guidance=(evidence:DurableValue['evidence'][number]['producer'])=>JSON.stringify(correctionSourceContext(source,'Full source',
    {...saved,evidence:[{anchorId:anchor.anchor_id,occurrenceIds:[],producer:evidence}]},[]))
  const located=guidance({...producer,location:{spans:[{segment:'p1_s0',start:0,end:4}],raw:'Unit'}})
  assert.equal(located,guidance(producer))
  assert.ok(!located.includes('location'))
})
test('value boxes never reach correction guidance: the bytes match those of a link without them',()=> {
  const anchor=source.evidence_index.anchors[0]
  const producer={path:['records',0,'title'],segment:'p1_s0',page:1,bbox_pt:null,verbatim:true,linked_by:'model' as const}
  const guidance=(evidence:DurableValue['evidence'][number]['producer'])=>JSON.stringify(correctionSourceContext(source,'Full source',
    {...saved,evidence:[{anchorId:anchor.anchor_id,occurrenceIds:[],producer:evidence}]},[]))
  const placed=guidance({...producer,value_boxes_pt:[[1,2,30,12]],alternative_boxes_pt:[{segment:'p2_s0',boxes_pt:[[3,4,32,14]]}]})
  assert.equal(placed,guidance(producer))
  assert.ok(!placed.includes('value_boxes')&&!placed.includes('alternative_boxes'))
})
test('compatibility preserves renames and excludes changed meaning or type for each target', () => {
  const value = 'A corrected title'
  const adapted = (node:SchemaNode) => adaptedCorrection(text,node,value)
  assert.equal(adapted({...text,name:'work_title'}),value)
  assert.equal(adapted({id:text.id,name:text.name,description:text.description,type:'number'}),undefined)
  assert.equal(adapted({...text,description:'A person name'}),undefined)
  assert.equal(adapted(text),value)
})
test('boolean, array and object corrections use the producing field contract', () => {
  assert.equal(correctionValueFits({id:'b',name:'flag',type:'boolean'},false),true)
  assert.equal(correctionValueFits({id:'b',name:'flag',type:'boolean'},'false'),false)
  assert.equal(correctionValueFits({id:'a',name:'names',type:'array',itemType:'string'},['Ada']),true)
  assert.equal(correctionValueFits({id:'a',name:'names',type:'array',itemType:'string'},[1]),false)
  assert.equal(correctionValueFits({id:'o',name:'work',type:'object',children:[text]},{title:'Book'}),true)
})
test('nested renames and presentation order preserve meaning and adapt typed object corrections by child identity',()=> {
  const original:SchemaNode={id:'list',name:'people',type:'array',children:[text,{id:'flag',name:'included',type:'boolean'}]}
  const renamed:SchemaNode={...original,name:'authors',children:[{id:'flag',name:'selected',type:'boolean'},{...text,name:'work_title'}]}
  assert.equal(fieldMeaning(original),fieldMeaning(renamed))
  assert.deepEqual(adaptedCorrection(original,renamed,[{title:'Book',included:false}]),[{work_title:'Book',selected:false}])
  assert.equal(adaptedCorrection(original,{...renamed,children:[{id:text.id,name:text.name,description:text.description,type:'number'}]},[{title:'Book',included:false}]),undefined)
})
test('changing Article list uniqueness retains saved correction compatibility', () => {
  const list: SchemaNode = { id: 'list', name: 'codes', type: 'array', itemType: 'string' }
  const unique: SchemaNode = { ...list, uniqueItems: true }
  assert.equal(fieldMeaning(list), fieldMeaning(unique))
  assert.deepEqual(adaptedCorrection(list, unique, ['A', 'A']), ['A', 'A'])
})
test('child ordering uses the same UTF-8 order as the Python planner',()=> {
  const node:SchemaNode={id:'person',name:'person',type:'object',children:[{id:'Z',name:'name',type:'string'},{id:'a',name:'age',type:'integer'}]}
  assert.equal(fieldMeaning(node),'f9283904936a43435df32890e041320ea421d6b269ae281ca876ebc11e659626')
})

test('a suggested note counts as no note, on a field and on its children',()=> {
  const node:SchemaNode={id:'person',name:'person',type:'object',children:[{id:'Z',name:'name',type:'string'},{id:'a',name:'age',type:'integer'}]}
  const suggested:SchemaNode={...node,description:'Generated.',descriptionSource:'suggested',children:[{...node.children![0]!,description:'Generated.',descriptionSource:'suggested'},node.children![1]!]}
  assert.equal(fieldMeaning(suggested),'f9283904936a43435df32890e041320ea421d6b269ae281ca876ebc11e659626')
  assert.notEqual(fieldMeaning({...node,description:'Generated.'}),fieldMeaning(node))
})

const alternative=(value:unknown)=>({value,segments:['p3_s0']})
const work:SchemaNode={id:'work',name:'work',type:'object',children:[{id:'t',name:'title',type:'string'},{id:'y',name:'year',type:'integer'}]}
const titles={path:['t'],alternatives:[alternative('A'),alternative('C')]}
const years={path:['y'],alternatives:[alternative(1827),alternative(1828)]}
const disputed=durableValueSchema.parse({...saved,node:work,modelValue:{title:null,year:1827},disagreement:[titles]})
test('a decision binds to the model value and each place\'s readings, never to where they were read',()=> {
  assert.equal(modelDigest(saved),'a5595d6633f64f2f08efa0c946b3ec6f94e9a9e5f28958669582fce245c21113')
  const relocated={...disputed,disagreement:[{...titles,alternatives:[...titles.alternatives].reverse()
    .map(a=>({...a,segments:[...a.segments,'p9_s0']}))}]}
  assert.equal(modelDigest(relocated),modelDigest(disputed))
  assert.notEqual(modelDigest({...disputed,disagreement:[{...titles,alternatives:[...titles.alternatives,alternative('D')]}]}),modelDigest(disputed))
  // A second part that comes to disagree changes what a decision on the whole value reviewed.
  assert.notEqual(modelDigest({...disputed,modelValue:{title:null,year:null},disagreement:[titles,years]}),modelDigest(disputed))
})
test('approving a disagreement takes exactly one of its own readings per place, never one by order',()=> {
  const both=durableValueSchema.parse({...disputed,modelValue:{title:null,year:null},disagreement:[titles,years]})
  assert.equal(resolvedValue(both,[]),undefined)
  assert.equal(resolvedValue(both,[{path:['t'],value:'A'}]),undefined)
  assert.equal(resolvedValue(both,[{path:['t'],value:'D'},{path:['y'],value:1827}]),undefined)
  assert.equal(resolvedValue(both,[{path:['t'],value:'A'},{path:['t'],value:'C'}]),undefined)
  assert.equal(resolvedValue(saved,[{path:[],value:'Original interpretation'}]),undefined)
  assert.deepEqual(resolvedValue(both,[{path:['y'],value:1828},{path:['t'],value:'C'}]),{title:'C',year:1828})
  assert.deepEqual(both.modelValue,{title:null,year:null})
  const title=durableValueSchema.parse({...saved,modelValue:null,disagreement:[{path:[],alternatives:titles.alternatives}]})
  assert.equal(resolvedValue(title,[{path:[],value:'A'}]),'A')
})

function invalid(message: string): never {
  throw Error(message)
}

test('the page, history and finalization agree about stale, private and legacy decisions', () => {
  const decision = durableCorrectionSchema.parse({ action: 'APPROVED', expectedRevision: 0, snapshotVersion: 1 })
  const candidate = reviewCandidate('c', saved, decision, 'source', null)
  assert.equal(candidate.sourceContext, null)
  const correction = { candidate, decision }
  const changed = { ...saved, modelValue: 'new reading' }
  const absent = { ...saved, id: 'absent', processing: 'absent' as const, modelValue: null }
  const cut = () => ({ correction, reviewRevision: 2 })
  const { projected, reviewCounts } = projectReviewPage([changed, absent], cut)
  assert.deepEqual(reviewCounts, { required: 1, approved: 0, edited: 0, rejected: 0, toCheck: 1 })
  assert.equal(projected[0]!.reviewRevision, 2)
  assert.equal(projected[0]!.correction, null)
  assert.equal(projected[0]!.historicalCorrection, correction)
  assert.equal(historyReading(changed, 1, correction).decisionIncompatible, true)
  assert.equal(reviewComplete([changed], cut), false)
  assert.equal(reviewComplete([saved, absent, { ...changed, lineage: ['native-empty-reconciled'] }], cut), true)
  const legacy = { decision }
  assert.equal(reviewComplete([saved], () => ({ correction: legacy })), false)
  assert.equal(reviewComplete([saved], () => ({ correction: legacy, legacyMatch: true })), true)
  assert.throws(() => valueDecision(absent, { ...decision, action: 'EDITED', value: null }, invalid))
})

test('the project summary and browser reader exclude the same retired readings from pilot eligibility', () => {
  const retired = { ...saved, schemaRevisionId: 'earlier', lineage: ['first', RETIRED_NATIVE_PLACEHOLDER] }
  assert.equal(projectReviewPage([retired], () => ({ correction: null })).reviewCounts.required, 0)
  assert.equal(savedRevision([retired]), null)
  assert.equal(savedRevision([retired, saved]), saved.schemaRevisionId)
  assert.equal(savedRevision([saved, { ...retired, lineage: [] }]), null)
  assert.equal(savedRevision([{ ...saved, schemaRevisionId: '' }, saved]), null)
})

test('an approval resolves only named producer readings, never a caller-provided value', () => {
  const input = durableCorrectionSchema.parse({
    action: 'APPROVED', choices: [{ path: ['t'], value: 'C' }], value: 'forged', expectedRevision: 0, snapshotVersion: 1,
  })
  const decision = valueDecision(disputed, input, invalid)
  const candidate = reviewCandidate('c', disputed, decision, 'source', {})
  const reading = historyReading(disputed, 3, { candidate, decision })
  assert.deepEqual(reading.decision, { action: 'APPROVED', value: { title: 'C', year: 1827 } })
  assert.throws(() => valueDecision(disputed, { ...input, choices: undefined }, invalid), /Choose one reading/)
})

test('a bulk cell action is atomic, path-deduplicated and preserves the preceding edit', () => {
  const table = durableValueSchema.parse({
    ...saved, path: ['items'], node: { id: 'items', name: 'items', type: 'array', children: [text] },
    modelValue: [{ title: 'A' }, { title: 'B' }],
  })
  const first = ['items', 0, 'title'], second = ['items', 1, 'title']
  const command = (fields: object) => durableCellApprovalSchema.parse({ snapshotVersion: 1, expectedRevision: 1, ...fields })
  const edit = cellDecision(table, command({ path: first, value: 'X' }), undefined, undefined, invalid)
  assert.equal(edit.action, 'PENDING')
  const mixed = command({ paths: [second, first], approved: true })
  assert.throws(() => cellDecision(table, mixed, undefined, edit.decision, invalid), /edit before approving/)
  assert.deepEqual(edit.decision.approvedCells, [])
  const bulk = command({ paths: [second, second], approved: true })
  const result = cellDecision(table, bulk, undefined, edit.decision, invalid)
  assert.equal(result.action, 'APPROVED')
  assert.deepEqual(result.tableCounts, { eligible: 2, approved: 1, edited: 1 })
  assert.deepEqual(result.cells, [{ path: second, state: 'approved' }])
  assert.deepEqual(result.decision.editedCells, [{ path: first, value: 'X' }])
  assert.throws(() => cellDecision(table, bulk, { action: 'REJECTED' }, undefined, invalid), /whole-value/)
})

test('history follows published and current revisions only, while feedback checks nested fields by identity', () => {
  const revisions = new Map([1, 2, 3].map(n => [String(n), { schemaRevisionId: String(n), revisionNumber: n }]))
  const history = historyRevisions({ selectionId: '2', pendingSelectionId: '3' }, ['2', '1'], id => revisions.get(id))
  assert.deepEqual(history.schemaRevisions.map(revision => revision.revisionNumber), [1, 2])
  assert.equal(history.pendingSchemaRevision?.revisionNumber, 3)
  assert.deepEqual(valueHistoryWindow(['A', 'B', 'C', 'B', 'A'], 'A', id => id), {
    same: ['A', 'A'], untraceableRevisions: 2,
  })
  const candidate = reviewCandidate('c', saved, { value: 'corrected' }, 'source', null)
  assert.equal(feedbackCompatibility()(candidate), 'not_evaluated')
  assert.equal(feedbackCompatibility([work])(candidate), 'incompatible')
  assert.equal(feedbackCompatibility([{ ...work, children: [{ ...text, name: 'renamed' }] }])(candidate), 'compatible')
})

test('recordIdentity is a catalog discovery property and does not change fieldMeaning', () => {
  const plain: SchemaNode = { id: 'rid', name: 'record_id', type: 'verbatim-string', description: 'Unique identifier.' }
  assert.equal(fieldMeaning({ ...plain, recordIdentity: true }), fieldMeaning(plain))
})

test('review readers accept committed cuts, including zero, and only finalize published snapshots', () => {
  assert.ok(committedVersion(0, 0))
  assert.ok(!committedVersion(0, 1, 1))
  assert.ok(committedVersion(1, 2, 1))
  assert.ok(committedVersion(2, 2))
  for (const invalid of [-1, 0.1, 3, Infinity, NaN]) assert.ok(!committedVersion(invalid, 2))
})

test('public review windows stay bounded even when the client requests an internal full read', () => {
  assert.deepEqual(reviewPageWindow({}), { offset: 0, limit: 100 })
  const request = { offset: 12, limit: 600, unbounded: true }
  assert.deepEqual(reviewPageWindow(request), { offset: 12, limit: 500 })
  assert.deepEqual(reviewPageWindow(request, { unbounded: true }), { offset: 12, limit: 600 })
  assert.deepEqual(reviewPageWindow({}, { unbounded: true }), { offset: 0, limit: Number.MAX_SAFE_INTEGER })
  for (const invalid of [{ offset: -1 }, { offset: 0.1 }, { limit: 0 }, { limit: 1.5 }, { limit: NaN }]) {
    assert.equal(reviewPageWindow(invalid), null)
    assert.equal(reviewPageWindow(invalid, { unbounded: true }), null)
  }
})
