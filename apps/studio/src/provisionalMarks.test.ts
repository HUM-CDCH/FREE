import { expect, it } from 'vitest'
import { decodeParsedDocument } from 'extraction/parsed-document'
import rawDocument from './assets/parsed_document.v2.json'
import { provisionalMarks as marksFor } from './provisionalMarks'
import type { RetainedValue } from './durableRailModel'

const provisionalMarks = (document: ReturnType<typeof decodeParsedDocument>, values: RetainedValue[]) => marksFor(document)(values)
const value=(extra:Partial<RetainedValue>={}):RetainedValue=>({id:'value',recordId:'record',fieldId:'title',path:['records',0,'title'],
  node:{id:'title',name:'title',type:'string'},modelValue:'Unique title',links:[],grounding:'provisional',processing:'saved',
  correction:null,...extra} as RetainedValue)
const source=(texts:string[])=>{
  const document=decodeParsedDocument(rawDocument), anchor=document.evidence_index.anchors.find(each=>each.kind==='text')!
  document.tables=[]
  document.content_stream=texts.map((text,index)=>({kind:'text',block_id:`b${index}`,text} as never))
  document.evidence_index.anchors=texts.map((_,index)=>({...anchor,anchor_id:`a${index}`,block_id:`b${index}`} as never))
  return document
}
it('shows an exact unique text match as a display-only preview without changing saved evidence',()=>{
  const saved=value(), before=structuredClone(saved)
  expect(provisionalMarks(source(['Title: Unique title.']),[saved])).toEqual([
    {key:'value',name:'title',value:'Unique title',field:'title',link:{resultPath:['records',0,'title'],evidenceAnchorId:'a0'}},
  ])
  expect(saved).toEqual(before)
})
it('never guesses an absent, partial-token or paraphrased location',()=>{
  for(const texts of [['Absent'],['Unique titles'],['unique title'],['e\u0301Unique title'],['Unique title\u0301']])
    expect(provisionalMarks(source(texts),[value()])).toEqual([])
  expect(provisionalMarks(source(['cafe\u0301s']),[value({modelValue:'cafe\u0301'})])).toEqual([])
})
it('marks all repeated occurrences across anchors (capped at 64) and dedupes within an anchor',()=>{
  expect(provisionalMarks(source(['Unique title','Unique title']),[value()]).map(m=>m.link.evidenceAnchorId)).toEqual(['a0','a1'])
  expect(provisionalMarks(source(['Unique title and Unique title']),[value()]).map(m=>m.link.evidenceAnchorId)).toEqual(['a0'])
  const many=Array.from({length:70},()=>'Unique title')
  expect(provisionalMarks(source(many),[value()])).toHaveLength(64)
})
it('requires at least 3 Unicode code points after trimming',()=>{
  for(const short of ['a','ab','  ab  ','😀😁'])
    expect(provisionalMarks(source([short]),[value({modelValue:short})])).toEqual([])
  for(const ok of ['abc','  abc  ','😀😁😂'])
    expect(provisionalMarks(source([ok.trim()]),[value({modelValue:ok})])).toHaveLength(1)
})
it('leaves completed, already linked, edited and missing values alone',()=>{
  for(const change of [{grounding:'ungrounded'},{links:[{resultPath:['records',0,'title'],evidenceAnchorId:'elsewhere'}]},
    {correction:{decision:{action:'EDITED',value:'Unique title'}}},{processing:'absent'}])
    expect(provisionalMarks(source(['Unique title']),[value(change as Partial<RetainedValue>)])).toEqual([])
})
it('previews each unlinked list item separately, keeping an existing citation',()=>{
  const saved=value({node:{id:'title',name:'title',type:'array',itemType:'string'},modelValue:['Unique title','Second title'],
    links:[{resultPath:['records',0,'title',0],evidenceAnchorId:'a0'}]} as Partial<RetainedValue>)
  const marks=provisionalMarks(source(['Unique title','Second title']),[saved])
  expect(marks).toHaveLength(1)
  expect(marks[0]).toMatchObject({key:'value#["records",0,"title",1]',name:'title › #2',value:'Second title',link:{evidenceAnchorId:'a1'}})
})

it('uses a table cell anchor for an unlinked list value',()=>{
  const document=source([])
  document.tables=[{table_id:'table',cells:[{cell_id:'cell',text:'Unique title'}]} as never]
  document.evidence_index.anchors=[{kind:'table_cell',anchor_id:'cell-anchor',logical_table_id:'table',cell_id:'cell'} as never]
  expect(provisionalMarks(document,[value()])[0]?.link.evidenceAnchorId).toBe('cell-anchor')
})

it('matches abstract objective, methods, and suggestions_for_further_research across OCR whitespace and punctuation spacing',()=>{
  const cases=[
    {
      fieldId:'objective',
      path:['records',0,'abstract','objective'],
      sourceText:'Objective:  Evaluate\tlong-term  outcomes\nin   clinic  settings .',
      cleanValue:'Evaluate long-term outcomes in clinic settings.',
      ocrValue:'Evaluate  long-term\toutcomes\n  in clinic  settings .',
    },
    {
      fieldId:'methods',
      path:['records',0,'abstract','methods'],
      sourceText:'Study   methods , including\t\nrandomized   enrollment ; blinded  review !',
      cleanValue:'Study methods, including randomized enrollment; blinded review!',
      ocrValue:'Study  methods ,  including randomized  enrollment ;  blinded review !',
    },
    {
      fieldId:'suggestions_for_further_research',
      path:['records',0,'abstract','suggestions_for_further_research'],
      sourceText:'Further   research\n  is  needed  on   follow-up  duration .',
      cleanValue:'Further research is needed on follow-up duration.',
      ocrValue:'Further\tresearch  is   needed\non follow-up  duration .',
    },
  ]
  for(const item of cases){
    const cleanRetained=value({id:item.fieldId,fieldId:item.fieldId,path:item.path,
      node:{id:item.fieldId,name:item.fieldId,type:'string'},modelValue:item.cleanValue})
    expect(provisionalMarks(source([item.sourceText]),[cleanRetained])).toEqual([
      {key:item.fieldId,name:item.fieldId,value:item.cleanValue,field:item.fieldId,
        link:{resultPath:item.path,evidenceAnchorId:'a0'}},
    ])
    const ocrRetained=value({id:item.fieldId,fieldId:item.fieldId,path:item.path,
      node:{id:item.fieldId,name:item.fieldId,type:'string'},modelValue:item.ocrValue})
    expect(provisionalMarks(source([item.cleanValue]),[ocrRetained])).toEqual([
      {key:item.fieldId,name:item.fieldId,value:item.ocrValue,field:item.fieldId,
        link:{resultPath:item.path,evidenceAnchorId:'a0'}},
    ])
  }
})

it('normalizes consecutive spaced punctuation, opening brackets, hyphenation, ligatures, soft hyphens, and NBSP',()=>{
  const sourceBlocks=[
    'The (  control   group . ) showed ... steady  gains . . .',
    'Subgroup [  cohort   B  ] reported  ﬁndings  on ﬂow\u00a0rates .',
    'Neuro-\nlogical  and  pre\u00adliminary  metrics  aligned .',
  ]
  const values=[
    value({id:'v1',modelValue:'(control group.) showed... steady gains...'}),
    value({id:'v2',modelValue:'[cohort B] reported findings on flow rates.'}),
    value({id:'v3',modelValue:'Neurological and preliminary metrics aligned.'}),
  ]
  expect(provisionalMarks(source(sourceBlocks),values).map(mark=>[mark.key,mark.link.evidenceAnchorId,mark.value])).toEqual([
    ['v1','a0','(control group.) showed... steady gains...'],
    ['v2','a1','[cohort B] reported findings on flow rates.'],
    ['v3','a2','Neurological and preliminary metrics aligned.'],
  ])
})

it('preserves terminal punctuation spacing and enforces the 3-codepoint threshold after normalization',()=>{
  expect(provisionalMarks(source(['1. First item']),[value({modelValue:'1.First item'})])).toEqual([])
  expect(provisionalMarks(source(['Dr. Smith noted']),[value({modelValue:'Dr.Smith noted'})])).toEqual([])
  expect(provisionalMarks(source(['a .']),[value({modelValue:'a .'})])).toEqual([])
  expect(provisionalMarks(source(['ab']),[value({modelValue:'\u00adab'})])).toEqual([])
})

it('matches normalized text inside table cell anchors',()=>{
  const document=source([])
  document.tables=[{table_id:'table',cells:[{cell_id:'cell',text:'Median  follow-up\n(  months . )'}]} as never]
  document.evidence_index.anchors=[{kind:'table_cell',anchor_id:'cell-anchor',logical_table_id:'table',cell_id:'cell'} as never]
  expect(provisionalMarks(document,[value({modelValue:'Median follow-up (months.)'})])[0]?.link.evidenceAnchorId).toBe('cell-anchor')
})

it('matches unlinked children of an abstract object and settled reading rows while skipping writing chips and disagreements',()=>{
  const document=source([
    'Objective:  Evaluate\tlong-term  outcomes .',
    'Methods ,  including  blinded  review ;',
    'Further   research\n  is  needed  on   age .',
  ])
  const abstractValue=value({
    id:'abstract-val',
    path:['records',0,'abstract'],
    node:{
      id:'abstract',
      name:'abstract',
      type:'object',
      children:[
        {id:'objective',name:'objective',type:'string'},
        {id:'methods',name:'methods',type:'string'},
        {id:'suggestions_for_further_research',name:'suggestions_for_further_research',type:'string'},
      ],
    },
    modelValue:{
      objective:'Evaluate long-term outcomes.',
      methods:'Methods, including blinded review;',
      suggestions_for_further_research:'Further research is needed on age.',
    },
    links:[{resultPath:['records',0,'abstract','objective'],evidenceAnchorId:'a0'}],
  } as Partial<RetainedValue>)
  const disagreementValue=value({
    id:'disagree',
    modelValue:'Evaluate long-term outcomes.',
    disagreement:[{path:['title'],alternatives:[]}],
  } as Partial<RetainedValue>)
  const numericValue=value({id:'num',modelValue:1234 as never})
  const readingRows=[
    {
      key:'reading:0:abstract.objective',
      resultPath:['records',0,'abstract','objective'],
      name:'abstract › objective',
      value:'Evaluate long-term outcomes.',
      extracted:'Evaluate long-term outcomes.',
      kind:'reading' as const,
      link:null,
      chip:null,
      evidence:null,
      doubt:null,
      changed:false,
      page:1,
    },
    {
      key:'reading:0:abstract.open',
      resultPath:['records',0,'abstract','open'],
      name:'abstract › open',
      value:'Further research is needed on age.',
      extracted:'Further research is needed on age.',
      kind:'reading' as const,
      link:null,
      chip:{text:'Writing',style:'neutral' as const},
      evidence:null,
      doubt:null,
      changed:false,
      page:1,
    },
  ]
  const marks=marksFor(document)([abstractValue,disagreementValue,numericValue],readingRows)
  expect(marks).toEqual([
    {
      key:'abstract-val#["records",0,"abstract","methods"]',
      name:'abstract › methods',
      value:'Methods, including blinded review;',
      field:'abstract',
      link:{resultPath:['records',0,'abstract','methods'],evidenceAnchorId:'a1'},
    },
    {
      key:'abstract-val#["records",0,"abstract","suggestions_for_further_research"]',
      name:'abstract › suggestions_for_further_research',
      value:'Further research is needed on age.',
      field:'abstract',
      link:{resultPath:['records',0,'abstract','suggestions_for_further_research'],evidenceAnchorId:'a2'},
    },
    {
      key:'reading:0:abstract.objective',
      name:'abstract › objective',
      value:'Evaluate long-term outcomes.',
      field:'abstract › objective',
      link:{resultPath:['records',0,'abstract','objective'],evidenceAnchorId:'a0'},
    },
  ])
})

it('preserves word boundaries and post-punctuation spacing around spaced punctuation',()=>{
  expect(provisionalMarks(source(['a . b']),[value({modelValue:'a.b'})])).toEqual([])
  expect(provisionalMarks(source(['Patient age .']),[value({modelValue:'Patient age.'})]).map(m=>m.link.evidenceAnchorId)).toEqual(['a0'])
  expect(provisionalMarks(source(['Patient age .']),[value({modelValue:'age'})]).map(m=>m.link.evidenceAnchorId)).toEqual(['a0'])
})
