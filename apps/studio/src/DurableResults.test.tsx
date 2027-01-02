// @vitest-environment jsdom
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode, useEffect, useState, type ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { DurableCellReceipt, DurablePage, EvidenceLink } from 'extraction/durable-types'
import { decodeParsedDocument } from 'extraction/parsed-document'
import rawDocument from './assets/parsed_document.v2.json'
import type { ExtractionAttempt } from '../shared/extraction.contract'
import { DurableResults } from './DurableResults'
import { DurableApiContext, getDefaultDurableApi } from './durableApi'
import { ownsMark } from './durableRailModel'
import { durableRequest, readDurable, readDurableHistory, readDurableHistorySummary, readValues } from './durableExtractionApi'
import { reviewDraft } from './durableReviewMachine'
import { createDurableReader, type DurableReader } from './durableReader'
import { createSelectionChannel, type SelectionChannel } from './selectionChannel'
import { ApiRequestError } from './api'
import { createCellDrafts, draftScope, type CellDrafts } from './cellDrafts'

vi.mock('./durableExtractionApi',()=>({durableRequest:vi.fn(),readDurable:vi.fn(),readDurableHistory:vi.fn(),readDurableHistorySummary:vi.fn(),readValues:vi.fn(),durableRoot:(id:string)=>`/api/extractions/${id}/durable`}))
afterEach(()=>{cleanup();vi.resetAllMocks()})

it('shows actionable PDF warnings on the displayed snapshot even with no saved rows', async () => {
  const issues = [
    { code: 'continuation_limit', pages: [4, 3] },
    { code: 'possible_repeated_prefix', pages: [7], path: ['private'] },
    { code: 'missing_fields', pages: [2], count: 2 },
    { code: 'derived_unverified', pages: [6, 8], message: 'private' },
    { code: 'derived_unverified', pages: [6, -1, 'private'] },
    { code: 'private' }, null,
  ]
  const page = { snapshotVersion: 1, feedbackVersion: 0, reviewCounts: { required: 0, toCheck: 0, approved: 0, edited: 0, rejected: 0 },
    values: [], total: 0, next: null, coverage: { diagnostics: { issues } } }
  vi.mocked(readDurable).mockResolvedValue({ state: {
    projectId: 'project', status: 'PAUSED', controlVersion: 1, snapshotVersion: 1,
    selection: { id: 'selection', ordinal: 1 }, pendingSelection: null, counts: { saved: 0, inFlight: 0 },
  }, page } as never)
  render(<Results attempt={{ extractionId: 'extraction', strategy: 'CATALOG' } as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={() => {}}/>)
  const warnings = (await screen.findByText('PDF reading warnings')).closest('details')!
  expect(warnings).toHaveAttribute('open')
  expect(within(warnings).getAllByRole('listitem')).toHaveLength(4)
  expect(warnings).toHaveTextContent('Pages 3–4 · The reader reached the continuation limit')
  expect(warnings).toHaveTextContent('Page 7 · A list may repeat earlier items')
  expect(warnings).toHaveTextContent('Page 2 · 2 field readings missing')
  expect(warnings).toHaveTextContent('Pages 6 and 8 · The independent check could not confirm a derived value')
  expect(warnings).not.toHaveTextContent('private')
})

it('names the producing template and the current revision without changing saved values',async()=>{
  const old={schemaRevisionId:'schema-old',extractionSchemaId:'schema-family',name:'Research',revisionNumber:9,recordScope:'records' as const}
  const current={schemaRevisionId:'schema-current',revisionNumber:14,recordScope:'document' as const}
  const value={id:'old-value',recordId:'reference',fieldId:'reference_number',path:['records',0,'reference_number'],selectionId:'original',schemaRevisionId:old.schemaRevisionId,
    node:{id:'reference_number',name:'reference_number',type:'string'},modelValue:'Reference 17',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={extractionId:'extraction',snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{},schemaRevisions:[old],schemaRevisionId:old.schemaRevisionId} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:1,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaRevisionId:old.schemaRevisionId},schemaRevisions:[old],pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  const onSchema=vi.fn()
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={current} onSchema={onSchema} onEvidence={()=>{}}/>)
  expect(await screen.findByText(/These results use template revision 9 \(many records\)/)).toBeVisible()
  expect(screen.getByText(/The current template is revision 14 \(one record\)/)).toBeVisible()
  expect(screen.getByText('Reference 17')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Open Template'}))
  expect(onSchema).toHaveBeenCalledOnce()
  expect(durableRequest).not.toHaveBeenCalled()
})

it('shows every saved table row and absent cell in list and one-by-one review',async()=>{
  const node={id:'remains',name:'remains',type:'object',children:[
    {id:'summary',name:'summary',type:'string'},
    {id:'parts',name:'parts',type:'array',children:[
      {id:'number',name:'number',type:'string'},
      {id:'description',name:'description',type:'string'},
      {id:'notes',name:'notes',type:'string'},
    ]},
  ]}
  const value={id:'value',recordId:'first',fieldId:node.id,path:['records',0,node.name],selectionId:'original',schemaRevisionId:'schema',node,
    modelValue:{summary:'Fragments survived.',parts:[
      {number:'A-1',description:'Tooth',notes:null},
      {number:'A-2',description:null,notes:'Recovered while cleaning'},
      {number:'A-3',description:'Bone fragments',notes:null},
    ]},evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'COMPLETED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/^To check remains (?!›)/}))
  // Too wide for the rail as columns: each row is a card of its fields.
  const checkTable=()=>{
    const rows=screen.getByRole('list',{name:'parts'})
    expect(within(rows).getAllByRole('listitem').map(row=>row.getAttribute('aria-label'))).toEqual(['parts #1','parts #2','parts #3'])
    expect(within(within(rows).getByRole('listitem',{name:'parts #2'})).getAllByRole('term').map(term=>term.textContent)).toEqual(['number','description','notes'])
    for(const text of ['A-1','Tooth','A-2','Recovered while cleaning','A-3','Bone fragments'])expect(within(rows).getByText(text)).toBeVisible()
    expect(within(rows).getAllByText('No value')).toHaveLength(3)
  }
  checkTable()
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  await screen.findByRole('list',{name:'parts'})
  checkTable()
})

it('publishes every source segment of a table value continued onto another page',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const original=document.evidence_index.anchors[0]
  document.evidence_index.anchors=[...document.evidence_index.anchors,
    {...original,anchor_id:'a_p1_s0'}, {...original,anchor_id:'a_p2_s0'}]
  const link={resultPath:['records',0,'description'],evidenceAnchorId:'a_p1_s0',precision:'segment',grounding:{
    linkedBy:'verification',support:'literal',precision:'segment',raw:'Fragments, probably tibia',itemSpans:null,
    textSpans:[{segment:'p1_s0',start:0,end:10},{segment:'p2_s0',start:0,end:15}],
    alternatives:[[{segment:'p3_s0',start:0,end:15}]],
  }}
  const value={id:'value',recordId:'first',fieldId:'description',path:['records',0,'description'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'description',name:'description',type:'string'},modelValue:'Fragments, probably tibia',evidence:[],links:[link],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'COMPLETED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  await screen.findByRole('button',{name:/To check description/})
  await waitFor(()=>expect(selection.snapshot().marks?.savedLinks?.map(saved=>saved.link.evidenceAnchorId)).toEqual(['a_p1_s0','a_p2_s0']))
})
/** The rail's History tab body, which Results renders guidance and saved versions into. */
const historySlot=()=>document.body.appendChild(document.createElement('div'))
const openDetails=(summary:HTMLElement)=>{const details=summary.closest('details')!;details.open=true;fireEvent(details,new Event('toggle'));return details}
/** Results with the workspace's reader of its attempt (the real reader over the mocked reads) and its selection
 *  channel, kept across renders; `reader` and `selection` pass ones the test drives. */
function Results({reader:given,selection:givenSelection,drafts:givenDrafts,...props}:Omit<ComponentProps<typeof DurableResults>,'reader'|'selection'|'drafts'>&{reader?:DurableReader;selection?:SelectionChannel;drafts?:CellDrafts}) {
  const [reader]=useState(()=>given??createDurableReader(props.attempt!))
  const [selection]=useState(()=>givenSelection??createSelectionChannel())
  const [drafts]=useState(()=>givenDrafts??createCellDrafts())
  useEffect(()=>()=>reader.dispose(),[reader])
  return <DurableResults {...props} reader={reader} selection={selection} drafts={drafts}/>
}

it.each(['FAILED','PAUSED','STOPPED','COMPLETED'] as const)('reports an empty result without mistaking %s for a completed search',async status=>{
  const page={snapshotVersion:0,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}}
  const state={extractionId:'extraction',projectId:'project',status,controlVersion:0,snapshotVersion:0,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[{id:'title',name:'title',type:'string'}]},resolved:{startPage:null}},pendingSelection:null,
    counts:{saved:0,inFlight:0},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  const empty=await screen.findByText(/No records were found in the source|No values have been saved/)
  expect(empty).toHaveTextContent(status==='COMPLETED'?'No records were found in the source.':'No values have been saved for this extraction.')
  expect(durableRequest).not.toHaveBeenCalled()
})

it('follows the latest saved results while the run reads its records, and keeps an open edit',async()=>{
  const value={id:'value',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Completed title',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const empty={snapshotVersion:0,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  const completed={...empty,snapshotVersion:1,reviewCounts:{...empty.reviewCounts,required:1,toCheck:1},values:[value],total:1}
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:0,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[{id:'title',name:'title',type:'string'}]},resolved:{startPage:null}},pendingSelection:null,
    counts:{saved:0,inFlight:1},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page:empty} as never)
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)})
    expect(screen.getByText('Starting')).toBeVisible()
    expect(screen.getByText('Finding the records in the source…')).toBeVisible()
    const found={...state,records:[{ordinal:0,page:1},{ordinal:1,page:2}],recordsFinal:true,reading:[0]}
    vi.mocked(readDurable).mockResolvedValue({state:found,page:empty} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(screen.getByText('Reading records')).toBeVisible()
    expect(screen.getByText('· 0 of 2')).toBeVisible()
    expect(screen.getByRole('region',{name:'Record 1, Reading…'})).toHaveTextContent('title')
    expect(screen.getByRole('region',{name:'Record 2, Queued'})).toBeVisible()
    vi.mocked(readDurable).mockResolvedValue({state:{...found,snapshotVersion:1,reading:[1]},page:completed} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(screen.getByText('Completed title')).toBeVisible()
    expect(screen.getByText('· 1 of 2')).toBeVisible()
    expect(screen.getByRole('region',{name:'Record 2, Reading…'})).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:/To check title/}))
    fireEvent.click(screen.getByRole('button',{name:'Edit'}))
    fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'My unsaved correction'}})
    const newer={...completed,snapshotVersion:2,values:[{...value,modelValue:'Newer title'}]}
    vi.mocked(readDurable).mockResolvedValue({state:{...found,status:'COMPLETED',snapshotVersion:2,reading:[]},page:newer} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('My unsaved correction')
    expect(screen.getByText(/A newer version of this value was saved/)).toBeVisible()
    expect(screen.getByText('Completed')).toBeVisible()
    expect(screen.queryByText(/Show the latest results/)).toBeNull()
  } finally {vi.useRealTimers()}
})

it('keeps an open edit when a later snapshot moves its value out of Check first',async()=>{
  const value={id:'value',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Completed title',evidence:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const read=(snapshotVersion:number,links:unknown[])=>({state:{extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[{id:'title',name:'title',type:'string'}]},resolved:{startPage:null}},pendingSelection:null,
    counts:{saved:1,inFlight:1},records:[{ordinal:0,page:1}],recordsFinal:true,reading:[]},
    page:{snapshotVersion,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[{...value,links}],total:1,next:null,coverage:{}}}) as never
  vi.mocked(readDurable).mockResolvedValue(read(1,[]))
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)})
    fireEvent.click(within(screen.getByRole('region',{name:'Check first'})).getByRole('button',{name:/To check title/}))
    fireEvent.click(screen.getByRole('button',{name:'Edit'}))
    fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'My unsaved correction'}})
    screen.getByRole('textbox',{name:'Reviewed value'}).focus()
    // The run links the value: nothing asks for it first any more, so its row is shown in its record.
    vi.mocked(readDurable).mockResolvedValue(read(2,[{resultPath:['records',0,'title'],evidenceAnchorId:'anchor',verbatim:true}]))
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
    expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('My unsaved correction')
    // The move takes the field out of the page and puts it back: it still has the keyboard.
    expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveFocus()
  } finally {vi.useRealTimers()}
})

it.each(['ARTICLE','CATALOG'] as const)('shows new review signals in %s without replacing the open edit or deciding the value',async strategy=>{
  const path=['records',0,'title']
  const node={id:'title',name:'title',type:'string'}
  const value={id:'value',recordId:'first',fieldId:'title',path,selectionId:'original',schemaRevisionId:'schema',
    node,modelValue:'Printed title',evidence:[],links:[{resultPath:path,evidenceAnchorId:'anchor',verbatim:true}],
    grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const attempt={extractionId:'extraction',strategy} as ExtractionAttempt
  const read=(assessmentVersion:number)=>({
    state:{extractionId:'extraction',projectId:'project',strategy,status:'COMPLETED',controlVersion:1,snapshotVersion:1,feedbackVersion:0,assessmentVersion,
      assessmentAwaited:!assessmentVersion,selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[node]},resolved:{startPage:null}},pendingSelection:null,
      counts:{saved:1,inFlight:0},records:[{ordinal:0,page:1}],recordsFinal:true,reading:[]},
    page:{snapshotVersion:1,feedbackVersion:0,assessmentVersion,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
      values:[{...value,check:assessmentVersion?{protocol:2,judgments:[
        {technique:'token',path,status:'ok',label:0},{technique:'embedding',path,status:'ok',label:0}]}:undefined}],total:1,next:null,coverage:{}}}) as never
  vi.mocked(readDurable).mockResolvedValue(read(0))
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)})
    fireEvent.click(screen.getByRole('button',{name:/^To check title/}))
    fireEvent.click(screen.getByRole('button',{name:'Edit'}))
    const draft=screen.getByRole('textbox',{name:'Reviewed value'})
    fireEvent.change(draft,{target:{value:'Researcher draft'}})
    draft.focus()
    expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
    // The completed run awaits its assessment: the next short read shows it once it commits.
    vi.mocked(readDurable).mockResolvedValue(read(1))
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Researcher draft')
    expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveFocus()
    expect(screen.getByRole('region',{name:'Check first'})).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
    fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
    expect(screen.getByText('Uncertain model reading.')).toBeVisible()
    expect(screen.getByText('Unusual value for this field.')).toBeVisible()
    expect(screen.getByRole('button',{name:/Approve and next/i})).toBeEnabled()
  } finally {vi.useRealTimers()}
})

it('shows the records discovery has found on the source as previews while it still looks for the records',async()=>{
  const empty={snapshotVersion:0,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:0,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[]},resolved:{startPage:null}},pendingSelection:null,counts:{saved:1,inFlight:1},records:null,reading:[],
    discovery:{found:[{segment:'p1_s0',label:'1'},{segment:'p1_s2',label:null}]}}
  vi.mocked(readDurable).mockResolvedValue({state,page:empty} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  expect(await screen.findByText('Finding records')).toBeVisible()
  expect(screen.getByText('· 2 found so far')).toBeVisible()
  expect(screen.getByText('Finding the records in the source…')).toBeVisible()
  // An earlier worker's event names each start alone: a preview of that block.
  await waitFor(()=>expect(selection.snapshot().marks?.records).toEqual([
    {key:'preview:0',state:'preview',label:'Preview · 1',segment:'p1_s0',ranges:[]},{key:'preview:1',state:'preview',label:'Preview',segment:'p1_s2',ranges:[]}]))
  // A record block is never a value or its Evidence: nothing links to it and nothing selects it.
  expect(selection.snapshot().marks!.savedLinks).toEqual([])
  expect(selection.snapshot().marks!.describe.size).toBe(0)
  expect(screen.getByRole('note')).toHaveTextContent('Light blue, dashed: a record still being found, its limits may change. Light blue, underlined: a record with settled limits. Other highlights are Evidence.')
})

it('draws each closed record over the preview it settles, apart from the Evidence, and drops every block once the run settles',async()=>{
  const line=(segment:string,start:number,end:number)=>({segment,start,end})
  const link={resultPath:['records',0,'title'],evidenceAnchorId:'a_p1_s0',precision:'segment'}
  const value={id:'value',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Early title',evidence:[],links:[link],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[value.node]},resolved:{startPage:null}},pendingSelection:null,counts:{saved:2,inFlight:1},
    // The plan has closed the first record; discovery still shows it, the next one (whose end the plan's second record
    // has since taken) and one no plan holds yet.
    records:[{ordinal:0,page:1,segment:'p1_s0',ranges:[line('p1_s0',0,40)]},{ordinal:1,page:1,segment:'p1_s1',ranges:[line('p1_s1',20,30)]}],recordsFinal:false,reading:[0],
    discovery:{found:[{segment:'p1_s0',label:'1',ranges:[line('p1_s0',0,25)]},{segment:'p1_s1',label:'2',ranges:[line('p1_s1',0,30)]},
      {segment:'p2_s0',label:null,ranges:[line('p2_s0',0,9)]}]}}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel()
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)})
    const marks=selection.snapshot().marks!
    expect(marks.records).toEqual([
      {key:'record:0',state:'closed',label:'Record 1',segment:'p1_s0',ranges:[line('p1_s0',0,40)]},
      {key:'record:1',state:'closed',label:'Record 2',segment:'p1_s1',ranges:[line('p1_s1',20,30)]},
      {key:'preview:1',state:'preview',label:'Preview · 2',segment:'p1_s1',ranges:[line('p1_s1',0,20)]},
      {key:'preview:2',state:'preview',label:'Preview',segment:'p2_s0',ranges:[line('p2_s0',0,9)]}])
    // The value's Evidence is the only link, the value the only thing to select or review.
    expect(marks.savedLinks).toEqual([{key:'value',link}])
    expect([...marks.describe.keys()]).toEqual(['value'])
    // A poll that says the same publishes the same blocks: the source places them once.
    vi.mocked(readDurable).mockResolvedValue({state:{...state,counts:{saved:3,inFlight:1}},page} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(selection.snapshot().marks!.records).toBe(marks.records)
    vi.mocked(readDurable).mockResolvedValue({state:{...state,status:'COMPLETED',recordsFinal:true,discovery:undefined},page} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(selection.snapshot().marks!.records).toEqual([])
    expect(selection.snapshot().marks!.savedLinks).toEqual([{key:'value',link}])
    expect(screen.queryByRole('note')).toBeNull()
  } finally {vi.useRealTimers()}
})

it.each(['ARTICLE','CATALOG'] as const)('shows provisional %s values on the document and replaces previews with verified links',async strategy=>{
  const document=decodeParsedDocument(rawDocument)
  const block=document.content_stream.find(each=>'text' in each)!
  if(!('text' in block))throw new Error('fixture has no source text')
  block.text='Title: An unambiguous early title.'
  const anchor=document.evidence_index.anchors.find(each=>each.kind==='text'&&each.block_id===block.block_id)!
  const value={id:'value',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'An unambiguous early title',evidence:[],links:[],grounding:'provisional',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[value.node]},resolved:{startPage:null}},pendingSelection:null,counts:{saved:1,inFlight:1},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel()
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results attempt={{extractionId:'extraction',strategy} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)})
    expect(selection.snapshot().marks?.savedLinks).toEqual([{key:'value',link:{resultPath:value.path,evidenceAnchorId:anchor.anchor_id}}])
    expect(selection.snapshot().marks?.describe.get('value')).toMatchObject({name:'title (preview, not verified)',style:'preview'})
    expect(screen.getByText('Preview highlights show matching text. Citations are still being checked.')).toBeVisible()
    expect(value.links).toEqual([])
    const link={resultPath:value.path,evidenceAnchorId:anchor.anchor_id,precision:'segment'}
    vi.mocked(readDurable).mockResolvedValue({state:{...state,snapshotVersion:2},page:{...page,snapshotVersion:2,values:[{...value,links:[link]}]}} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(selection.snapshot().marks?.describe.get('value')).toMatchObject({name:'title',style:'link'})
    expect(selection.snapshot().marks?.savedLinks).toEqual([{key:'value',link}])
    expect(screen.queryByText('Preview highlights show matching text. Citations are still being checked.')).toBeNull()
    // A failed or stopped run never leaves a display-only hint looking like settled evidence.
    vi.mocked(readDurable).mockResolvedValue({state:{...state,status:'FAILED',snapshotVersion:3},page:{...page,snapshotVersion:3}} as never)
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(selection.snapshot().marks?.savedLinks).toEqual([])
  } finally {vi.useRealTimers()}
})

it('navigates from a closed Article field while the same call is writing another field',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:0,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:['title','next'].map(name=>({name,id:name,type:'string'}))}},
    counts:{saved:0,inFlight:1},records:null,reading:[],fieldPreview:[{values:{title:'Unit 7',next:'Unit 7'},open:[['next']]}]}
  const page={snapshotVersion:0,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel(),show=vi.fn()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={show} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Preview source for title'}))
  const anchor=document.evidence_index.anchors[0]!.anchor_id
  expect(show).toHaveBeenCalledWith(anchor,undefined,{evidenceAnchorId:anchor,resultPath:['records',0,'title']})
  expect(screen.queryByRole('button',{name:'Preview source for next'})).toBeNull()
  const mark=selection.snapshot().marks!.savedLinks[0]!
  act(()=>{selection.select(mark.key,false,'extraction')})
  expect(durableRequest).not.toHaveBeenCalled()
  expect(screen.queryByRole('button',{name:'Approve'})).toBeNull()
})

it('keeps the closed records on the source while their values are still being read',async()=>{
  const empty={snapshotVersion:0,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:0,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[]},resolved:{startPage:null}},pendingSelection:null,counts:{saved:1,inFlight:1},
    records:[{ordinal:0,page:1,segment:'p1_s0'},{ordinal:1,page:2,segment:'p2_s0'}],recordsFinal:true,reading:[0]}
  vi.mocked(readDurable).mockResolvedValue({state,page:empty} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  expect(await screen.findByText('Reading records')).toBeVisible()
  // A plan that names each record's start alone still shows its block.
  await waitFor(()=>expect(selection.snapshot().marks?.records).toEqual([
    {key:'record:0',state:'closed',label:'Record 1',segment:'p1_s0',ranges:[]},{key:'record:1',state:'closed',label:'Record 2',segment:'p2_s0',ranges:[]}]))
  expect(selection.snapshot().marks!.savedLinks).toEqual([])
  expect(selection.snapshot().marks!.describe.size).toBe(0)
})

it('lists the records found so far, with no total, while a pipelined run reads them and discovery still looks',async()=>{
  const value={id:'value',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Early title',evidence:[],links:[],grounding:'provisional',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[{id:'title',name:'title',type:'string'}]},resolved:{startPage:null}},pendingSelection:null,
    counts:{saved:3,inFlight:2},records:[{ordinal:0,page:1},{ordinal:1,page:1},{ordinal:2,page:2}],recordsFinal:false,reading:[1],
    discovery:{found:[{segment:'p1_s0',label:'1'},{segment:'p1_s1',label:'2'},{segment:'p2_s0',label:'3'},{segment:'p3_s0',label:'4'}]}}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  expect(await screen.findByText('Finding records')).toBeVisible()
  expect(screen.getByText('· 4 found so far · 1 read')).toBeVisible()
  expect(screen.getByText('Early title')).toBeVisible()
  expect(screen.getByRole('region',{name:'Record 2, Reading…'})).toBeVisible()
  expect(screen.getByRole('region',{name:'Record 3, Queued'})).toBeVisible()
  await waitFor(()=>expect(selection.snapshot().marks?.records?.filter(block=>block.state==='preview')).toHaveLength(4))
})

it('follows the reader from Pausing to Paused, then no longer at the run\'s pace, and names a record of missing values',async()=>{
  const absent={id:'value',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:null,evidence:[],links:[],grounding:'provisional',processing:'absent',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[absent],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'PAUSING',controlVersion:1,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[{id:'title',name:'title',type:'string'}]},resolved:{startPage:null}},pendingSelection:null,
    counts:{saved:1,inFlight:1},records:[{ordinal:0,page:1},{ordinal:1,page:2}],recordsFinal:true,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const attempt={extractionId:'extraction',strategy:'CATALOG',executionStatus:'PAUSING'} as ExtractionAttempt
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)})
    expect(screen.getByText('Pausing')).toBeVisible()
    // Only a decision checks a value: the record's one value is missing, so nothing in it was checked.
    expect(screen.getByRole('region',{name:'Record 1, no values'})).toBeVisible()
    expect(screen.queryByText('all checked')).toBeNull()
    vi.mocked(readDurable).mockResolvedValue({state:{...state,status:'PAUSED',counts:{saved:1,inFlight:0}},page} as never)
    // The status line and the run button follow the same reader, read again at the run's pace.
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(screen.getByText('Paused')).toBeVisible()
    expect(readDurable).toHaveBeenCalledTimes(2)
    // Settled, it is no longer read at the run's pace.
    await act(async()=>{await vi.advanceTimersByTimeAsync(4500)})
    expect(readDurable).toHaveBeenCalledTimes(2)
  } finally {vi.useRealTimers()}
})

it('shows stored methods with their input selections, and names unresolved effective methods',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'pending',ordinal:3},pendingSelection:null,counts:{saved:0,inFlight:0}},page} as never)
  const provider=(key:string,model:string)=>({key,model,adapter:'gliformer',adapterVersion:1,
    nativeInfo:{protocol:3,model,identity:'native-model-v2',max_input_tokens:8192}})
  const history={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-first',schemaTree:{},method:{models:{fields:'requested-first'},settings:{article:{context:'bounded'}}},resolved:{}},
      {id:'second',ordinal:2,schemaRevisionId:'schema-second',schemaTree:{},method:{models:{fields:'requested-second'},settings:{article:{context:'full'}}},resolved:{}},
      {id:'pending',ordinal:3,schemaRevisionId:'schema-pending',schemaTree:{},method:{models:null,settings:{article: REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[
      {id:'second',configuration:{models:{fields:provider('resolved-second','served-second'),reasoning:provider('reasoning-second','reasoner-second')},options:{article:{context:'full'}},planner:1,protocols:{calls:1,source:'document'}}},
      {id:'first',configuration:{models:{fields:provider('resolved-first','served-first'),reasoning:provider('reasoning-first','reasoner-first')},options:{article:{context:'bounded',context_tokens:8192}},planner:1,protocols:{calls:1,source:'document'}}},
    ],
    plans:[{id:'first-plan',generation:1,stage:'unified-execution:0123456789abcdef',
      manifest:{selectionId:'first',execution:{method:null,prompt_version:11}}}],
    snapshots:[],finalizations:[],captures:[
      {id:'metadata',selectionId:'first',output:{inputTokens:2}},
      {id:'desktop-loop',selectionId:'first',output:{whitespaceLoop:'stream',inputTokens:null}},
      {id:'desktop-bound',selectionId:'first',output:{whitespaceRecovery:true,inputTokens:12,outputTokens:20}},
      {id:'web-loop',selectionId:'second',output:{calls:[{ok:false,error:'the reply ran into a whitespace loop (finish_reason length)'}]}},
      {id:'web-bound',selectionId:'second',request:{body:{max_whitespace:16}},output:{calls:[{ok:true}]}},
    ],
  }
  vi.mocked(readDurableHistorySummary).mockResolvedValue(history as never)
  vi.mocked(readDurableHistory).mockResolvedValue(history as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  expect(await screen.findByText(/model served-second · template changed/)).toBeVisible()
  expect(screen.getByText(/model not recorded yet · template changed/)).toBeVisible()
  expect(screen.getByRole('region',{name:'Inputs'})).not.toHaveTextContent(/schema-|resolved-/)
  // The full history, with every call's request, is read only for audit.
  expect(readDurableHistory).not.toHaveBeenCalled()
  openDetails(screen.getByText('Technical details (for audit)'))
  await screen.findByText('Input selection 1 · template schema-f')
  expect(screen.getAllByText('Recorded request and output details')).toHaveLength(5)
  expect(screen.getAllByText(/ · whitespace recovery$/)).toHaveLength(2)
  expect(screen.getAllByText(/ · whitespace loop$/)).toHaveLength(2)
  expect(screen.getAllByText(/provider may charge for both calls/)).toHaveLength(2)
  expect(screen.getByText(/Token usage was not reported/)).toBeInTheDocument()
  expect(screen.queryByText('Exact producing request and output')).not.toBeInTheDocument()
  for (const ordinal of [1,2,3]) {
    const selection=screen.getByText(new RegExp(`^Input selection ${ordinal} · template `)).closest('details')!
    selection.open=true;fireEvent(selection,new Event('toggle'))
  }
  const plans=within(screen.getByRole('region',{name:'Recorded execution plans for input selection 1'}))
  const plan=openDetails(plans.getByText('Recorded execution · generation 1'))
  expect(JSON.parse(within(plan).getByText(/"execution":/).textContent!).execution).toEqual({method:null,prompt_version:11})
  const first=within(screen.getByRole('region',{name:'Stored settings for input selection 1'}))
  expect(first.getByText(/served-first · model key resolved-first · gliformer adapter version 1/)).toBeVisible()
  expect(first.getByText(/reasoner-first · model key reasoning-first/)).toBeVisible()
  expect(first.getByText(/Planner version 1 · call protocol version 1 · source scope document/)).toBeVisible()
  expect(first.getByText('Stored resolved settings').nextElementSibling).toHaveTextContent('"context_tokens": 8192')
  expect(first.getByText(/"requested-first"/)).toBeVisible()
  expect(first.queryByText(/served-second/)).toBeNull()
  const native=first.getAllByText('Native model protocol and identity')[0]!.closest('details')!
  native.open=true;fireEvent(native,new Event('toggle'))
  expect(within(native).getByText(/"protocol": 3/)).toBeVisible()
  const second=within(screen.getByRole('region',{name:'Stored settings for input selection 2'}))
  expect(second.getByText(/served-second · model key resolved-second/)).toBeVisible()
  expect(second.getByText(/"requested-second"/)).toBeVisible()
  const pending=within(screen.getByRole('region',{name:'Stored settings for input selection 3'}))
  expect(pending.getByText('Effective method: Not recorded')).toBeVisible()
  expect(pending.queryByText('Effective model choices')).toBeNull()
})

it.each([
  {name:'a completed run migrated from defaults 11',versions:[11]},
  {name:'a run resumed with defaults 12',versions:[11,12]},
  {name:'a selection without an execution record',versions:[]},
])('keeps recorded executions separate from migrated selection settings for $name',async({versions})=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'COMPLETED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:0,inFlight:0}},page} as never)
  const execution=(defaults:number)=>({version:1,method:{defaults},models:{fields:`recorded-model-${defaults}`},
    effective:{stages:{entry:{input_tokens:8192,output_tokens:4096}}},prompt_version:defaults})
  const history={
    selections:[{id:'original',ordinal:1,schemaRevisionId:'schema-first',schemaTree:{},method:{models:null,settings:{unified:{defaults:12}}},resolved:{}}],
    effective:[{id:'original',configuration:{models:{},options:{unified:{defaults:12}},planner:1,protocols:{calls:1,source:'document'}}}],
    plans:[...versions.map(defaults=>({id:`plan-${defaults}`,generation:1,stage:`unified-execution:record-${defaults}`,
      manifest:{selectionId:'original',execution:execution(defaults)}})),
      {id:'discovery',generation:1,stage:'unified-discovery',manifest:{selectionId:'original',units:[]}},
      {id:'other',generation:1,stage:'unified-execution:other',manifest:{selectionId:'another-selection',execution:execution(99)}}],
    snapshots:[...versions.map((defaults,index)=>({id:`snapshot-${defaults}`,version:index+1,values:[],
      coverage:{diagnostics:{execution:execution(defaults),execution_sha256:`digest-${defaults}`}}})),
      {id:'without-execution',version:3,values:[],coverage:{}}],
    finalizations:[],captures:[],
  }
  const unchanged=JSON.stringify(history)
  vi.mocked(readDurableHistorySummary).mockResolvedValue(history as never)
  vi.mocked(readDurableHistory).mockResolvedValue(history as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  expect(readDurableHistory).not.toHaveBeenCalled()
  openDetails(screen.getByText('Technical details (for audit)'))
  openDetails(await screen.findByText('Input selection 1 · template schema-f'))
  expect(screen.queryByRole('heading',{name:'Method used'})).toBeNull()
  const stored=within(screen.getByRole('region',{name:'Stored settings for input selection 1'}))
  expect(stored.getByText('Stored method').nextElementSibling).toHaveTextContent('"defaults": 12')
  const recorded=within(screen.getByRole('region',{name:'Recorded execution plans for input selection 1'}))
  expect(recorded.queryByText(/defaults 99/)).toBeNull()
  expect(recorded.getByText(/A resumed extraction can have more than one recorded plan/)).toBeVisible()
  if(!versions.length)expect(recorded.getByText('Execution record: Not recorded')).toBeVisible()
  for(const defaults of versions) {
    const details=openDetails(recorded.getByText(`Many-records defaults ${defaults} · generation 1`))
    expect(JSON.parse(within(details).getByText(/"execution":/).textContent!).execution).toEqual(execution(defaults))
    const snapshot=openDetails(screen.getByText(`Saved result snapshot ${versions.indexOf(defaults)+1} · values and lineage`))
    const publication=openDetails(within(snapshot).getByText('Execution recorded at publication'))
    expect(within(publication).getByText(/"execution":/)).toHaveTextContent(`"defaults": ${defaults}`)
    expect(within(publication).getByText(/"execution":/)).toHaveTextContent(`digest-${defaults}`)
    expect(within(publication).getByText(/Retained values can come from earlier executions/)).toBeVisible()
  }
  if(!versions.includes(12))expect(recorded.queryByText('Many-records defaults 12 · generation 1')).toBeNull()
  const without=openDetails(screen.getByText('Saved result snapshot 3 · values and lineage'))
  expect(within(without).queryByText('Execution recorded at publication')).toBeNull()
  expect(JSON.stringify(history)).toBe(unchanged)
})

it('ignores review keys outside Results, while hidden, and on repeat',async()=>{
  const value={...reviewValue('title','Saved title'),id:'value',recordId:'document',fieldId:'title',selectionId:'original'}
  const page={...reviewPage(),reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  vi.mocked(durableRequest).mockImplementation(async(_url,body)=>body?{revision:1}:page)
  const view=render(<><button>Outside</button><div data-testid="results"><Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}}/></div></>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  const approve=screen.getByRole('button',{name:'Approve and next'})
  fireEvent.keyDown(screen.getByRole('button',{name:'Outside'}),{key:'a'})
  fireEvent.keyDown(approve,{key:'a',repeat:true})
  fireEvent.keyDown(approve,{key:'z'})
  const panel=screen.getByTestId('results');panel.hidden=true
  fireEvent.keyDown(approve,{key:'r'})
  expect(durableRequest).not.toHaveBeenCalled()
  panel.hidden=false
  fireEvent.keyDown(approve,{key:'a'})
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/value',expect.objectContaining({action:'APPROVED'})))
  view.unmount()
})

it('cancels editing before leaving one-by-one and restores heading keyboard focus',async()=>{
  const value={...reviewValue('title','First title'),id:'value',recordId:'document',fieldId:'title',selectionId:'original'}
  const page={...reviewPage(),reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},values:[value,{...value,id:'next',modelValue:'Next title'}],total:2,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:2,inFlight:0}},page} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  const heading=screen.getByRole('heading',{name:'First title'})
  expect(heading).toHaveFocus()
  fireEvent.keyDown(heading,{key:'e'})
  fireEvent.keyDown(screen.getByRole('textbox',{name:'Reviewed value'}),{key:'Escape'})
  expect(screen.queryByRole('textbox',{name:'Reviewed value'})).toBeNull()
  expect(screen.getByRole('heading',{name:'First title'})).toHaveFocus()
  fireEvent.keyDown(screen.getByRole('heading',{name:'First title'}),{key:'e'})
  const save=screen.getByRole('button',{name:'Save and next'});save.focus()
  fireEvent.keyDown(save,{key:'j'})
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toBeVisible()
  fireEvent.keyDown(save,{key:'Escape'})
  expect(screen.queryByRole('textbox',{name:'Reviewed value'})).toBeNull()
  const restored=screen.getByRole('heading',{name:'First title'})
  expect(restored).toHaveFocus()
  fireEvent.keyDown(restored,{key:'j'})
  expect(screen.getByRole('heading',{name:'Next title'})).toHaveFocus()
  expect(durableRequest).not.toHaveBeenCalled()
})

it.each(['More result actions','Run details'])('gives portaled %s keyboard ownership before the review',async(name)=>{
  const value={...reviewValue('title','First title'),id:'value',recordId:'document',fieldId:'title',selectionId:'original'}
  const page={...reviewPage(),reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},values:[value,{...value,id:'next',modelValue:'Next title'}],total:2,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:2,inFlight:0}},page} as never)
  const slot=historySlot()
  const view=render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}} headerSlot={slot}/>)
  expect(view.container.contains(slot)).toBe(false)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  const overlay=screen.getByRole('button',{name});overlay.focus();fireEvent.click(overlay)
  expect(slot.contains(overlay)).toBe(true)
  expect(overlay).toHaveAttribute('aria-expanded','true')
  // Keep both overlays open: Escape must use the same drawer-before-menu priority from the portal.
  if(name==='More result actions'){
    const details=screen.getByRole('button',{name:'Run details'})
    fireEvent.click(details)
    fireEvent.keyDown(details,{key:'Escape'})
    expect(details).toHaveAttribute('aria-expanded','false')
    expect(overlay).toHaveAttribute('aria-expanded','true')
  }
  const target=name==='More result actions'?screen.getByRole('menuitem',{name:'Export…'}):overlay
  target.focus()
  for(const modifiers of [{repeat:true},{ctrlKey:true},{altKey:true},{metaKey:true}]){
    fireEvent.keyDown(target,{key:'Escape',...modifiers})
    expect(overlay).toHaveAttribute('aria-expanded','true')
  }
  view.container.hidden=true
  fireEvent.keyDown(target,{key:'Escape'})
  expect(overlay).toHaveAttribute('aria-expanded','true')
  view.container.hidden=false
  for(const key of ['a','r','e','j','k','z'])fireEvent.keyDown(target,{key})
  expect(durableRequest).not.toHaveBeenCalled()
  expect(screen.queryByRole('textbox',{name:'Reviewed value'})).toBeNull()
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  fireEvent.keyDown(target,{key:'Escape'})
  expect(overlay).toHaveAttribute('aria-expanded','false')
  const heading=screen.getByRole('heading',{name:'First title'})
  expect(heading).toHaveFocus()
  fireEvent.keyDown(overlay,{key:'j'})
  expect(screen.getByRole('heading',{name:'Next title'})).toHaveFocus()
})

it('keeps menu Escape available while a correction save is pending and suspends decisions',async()=>{
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Saved title',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  vi.mocked(durableRequest).mockReturnValue(new Promise(()=>{}))
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.keyDown(screen.getByRole('heading',{name:'Saved title'}),{key:'a'})
  await screen.findByText('Saving your decision…')
  fireEvent.keyDown(screen.getByRole('heading',{name:'Saved title'}),{key:'r'})
  const menu=screen.getByRole('button',{name:'More result actions'});fireEvent.click(menu)
  const target=screen.getByRole('menuitem',{name:'Export…'});target.focus()
  fireEvent.keyDown(target,{key:'a'});fireEvent.keyDown(target,{key:'Escape'})
  expect(menu).toHaveAttribute('aria-expanded','false')
  expect(screen.getByRole('heading',{name:'Saved title'})).toHaveFocus()
  expect(durableRequest).toHaveBeenCalledTimes(1)
})

it.each(['ARTICLE', 'CATALOG'] as const)('opens a %s PDF value with its own boxes when no parsed anchor matches', async strategy => {
  const document = decodeParsedDocument(rawDocument)
  const path = ['records', 0, 'site']
  const link = { resultPath: path, evidenceAnchorId: 'b_p1_1000_2000_8000_3200', page: 1, precision: 'segment',
    valueBoxes: [{ x0: 10, y0: 20, x1: 80, y1: 32 }], verbatim: true }
  const value = { id: 'value', recordId: 'first', fieldId: 'site', path, selectionId: 'original', schemaRevisionId: 'schema',
    node: { id: 'site', name: 'site', type: 'string' }, modelValue: 'Hill', evidence: [], links: [link], grounding: 'grounded',
    processing: 'saved', lineage: [], correction: null, historicalCorrection: null }
  const page = { snapshotVersion: 1, feedbackVersion: 0, reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 },
    values: [value], total: 1, next: null, coverage: {} }
  const method = { settings: { reader: 'vision-v1' }, models: null }
  vi.mocked(readDurable).mockResolvedValue({ state: { projectId: 'project', status: 'COMPLETED', controlVersion: 1, snapshotVersion: 1,
    selection: { id: 'original', ordinal: 1, method }, pendingSelection: null, counts: { saved: 1, inFlight: 0 } }, page } as never)
  const selection = createSelectionChannel()
  const onEvidence = vi.fn()
  const attempt = { extractionId: 'extraction', strategy, requestedSettings: method.settings } as ExtractionAttempt
  render(<Results attempt={attempt} document={document} currentSchema={null} onEvidence={onEvidence} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Review one by one' }))
  expect(onEvidence).toHaveBeenCalledWith(link.evidenceAnchorId, undefined, expect.objectContaining(link))
  expect(selection.snapshot().marks?.savedLinks).toEqual([{ key: 'value', link }])
  expect(document.evidence_index.anchors.some(anchor => anchor.anchor_id === link.evidenceAnchorId)).toBe(false)
})

it('keeps native document navigation tied to rail selection and preserves mark selection intent',async()=>{
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'First title',evidence:[],links:[{evidenceAnchorId:'anchor',resultPath:['records',0,'title'],precision:'segment'}],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const other={...value,id:'other',fieldId:'other',path:['records',0,'other'],node:{id:'other',name:'other',type:'string'},modelValue:'Second title',
    links:[{evidenceAnchorId:'second-anchor',resultPath:['records',0,'other'],precision:'input'}]}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},values:[value,other],total:2,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:2,inFlight:0}},page} as never)
  const onEvidence=vi.fn(),replacement=vi.fn(),selection=createSelectionChannel()
  const props={attempt:{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt,document:decodeParsedDocument(rawDocument),currentSchema:null,selection}
  const view=render(<Results {...props} onEvidence={onEvidence}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith('anchor',undefined,expect.objectContaining({precision:'segment'}))
  expect(new Set(selection.snapshot().marks!.describe.keys())).toEqual(new Set(['value','other']))
  view.rerender(<Results {...props} onEvidence={replacement}/>)
  expect(replacement).not.toHaveBeenCalled()
  // A mark's request reveals the list without moving the source.
  act(()=>{selection.select('other',false,'extraction')})
  expect(screen.getByRole('region',{name:'Review other'})).toBeVisible()
  expect(replacement).not.toHaveBeenCalled()
  expect(screen.queryByRole('button',{name:'Leave one-by-one review, back to the list'})).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:/To check title First title/}))
  expect(replacement).toHaveBeenCalledExactlyOnceWith('anchor',undefined,expect.objectContaining({precision:'segment'}))
})

it('starts no read of the latest values while the rail is collapsed, and catches up once it opens',async()=>{
  const page=(snapshotVersion:number)=>({snapshotVersion,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}})
  let state={projectId:'project',status:'RUNNING',controlVersion:1,snapshotVersion:1,feedbackVersion:0,selection:{id:'original',ordinal:1},
    pendingSelection:null,counts:{saved:0,inFlight:1},records:null,reading:[]}
  // As the real read: without pages it keeps the values it was given.
  vi.mocked(readDurable).mockImplementation(async(_id,_signal,previous,pages)=>({state,page:pages?page(state.snapshotVersion):previous}) as never)
  const onReviewProgress=vi.fn(),pages=()=>vi.mocked(readDurable).mock.calls.map(call=>call[3])
  const props={attempt:{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt,document:null,currentSchema:null,onEvidence:()=>{},onReviewProgress}
  vi.useFakeTimers()
  try {
    let view!:ReturnType<typeof render>
    await act(async()=>{view=render(<Results {...props}/>)})
    expect(pages()).toEqual([true])
    view.rerender(<Results {...props} railOpen={false}/>)
    state={...state,snapshotVersion:2}
    await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
    expect(pages()).toEqual([true,false])
    // The ring keeps its last progress.
    expect(onReviewProgress).toHaveBeenLastCalledWith(expect.objectContaining({snapshotVersion:1}))
    view.rerender(<Results {...props}/>)
    await act(async()=>{await vi.advanceTimersByTimeAsync(0)})
    expect(pages()).toEqual([true,false,true])
    expect(onReviewProgress).toHaveBeenLastCalledWith(expect.objectContaining({snapshotVersion:2}))
  } finally {vi.useRealTimers()}
})

it('follows nothing on the document while the rail is collapsed, and the one-by-one value once it opens',async()=>{
  const document=decodeParsedDocument(rawDocument),first=document.evidence_index.anchors[0]!.anchor_id,second='second-anchor'
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'First title',evidence:[],links:[{evidenceAnchorId:first,resultPath:['records',0,'title'],precision:'segment'}],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const next={...value,id:'next',modelValue:'Next title',links:[{evidenceAnchorId:second,resultPath:['records',0,'title'],precision:'segment'}]}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},values:[value,next],total:2,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:2,inFlight:0}},page} as never)
  const onEvidence=vi.fn(),selection=createSelectionChannel()
  const props={attempt:{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt,document,currentSchema:null,onEvidence,selection}
  const view=render(<Results {...props}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith(first,undefined,expect.objectContaining({precision:'segment'}))
  expect(selection.snapshot().dim).toEqual(value.links[0])
  view.rerender(<Results {...props} railOpen={false}/>)
  expect(selection.snapshot().dim).toBeNull()
  // One-by-one moves on while collapsed, as when a decision saved before the collapse lands.
  fireEvent.keyDown(screen.getByRole('heading',{name:'First title'}),{key:'j'})
  expect(screen.getByRole('heading',{name:'Next title'})).toBeVisible()
  expect(onEvidence).toHaveBeenCalledOnce()
  expect(selection.snapshot().dim).toBeNull()
  view.rerender(<Results {...props}/>)
  expect(onEvidence).toHaveBeenCalledTimes(2)
  expect(onEvidence).toHaveBeenLastCalledWith(second,undefined,expect.objectContaining({precision:'segment'}))
  expect(selection.snapshot().dim).toEqual(next.links[0])
})

it('defers native Evidence navigation until its pinned source arrives and follows once',async()=>{
  const document=decodeParsedDocument(rawDocument),anchor=document.evidence_index.anchors[0]!.anchor_id
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Saved title',evidence:[],links:[{evidenceAnchorId:anchor,resultPath:['records',0,'title'],precision:'segment'}],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,sourceRevisionId:'pinned',
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  const source=Promise.withResolvers<unknown>()
  vi.mocked(durableRequest).mockReturnValue(source.promise)
  const onEvidence=vi.fn(),replacement=vi.fn(),props={attempt:{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt,
    document,documentRevisionId:'newer',currentSchema:null}
  const view=render(<Results {...props} onEvidence={onEvidence}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  expect(onEvidence).not.toHaveBeenCalled()
  await act(async()=>source.resolve({sourceRevisionId:'pinned',document,markdown:'# Saved source'}))
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith(anchor,undefined,expect.objectContaining({precision:'segment'}))
  view.rerender(<Results {...props} onEvidence={replacement}/>)
  expect(replacement).not.toHaveBeenCalled()
})

it('names an older snapshot in the status line and marks only the shown cut in History',async()=>{
  const base={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'one',schemaRevisionId:'schema-one',
    node:{id:'title',name:'title',type:'string'},modelValue:'Title',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page=(snapshotVersion:number,feedbackVersion:number,finalization:{id:string}|null=null)=>({snapshotVersion,feedbackVersion,finalization,
    reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},status:'COMPLETED',values:[base],total:1,next:null,coverage:{}}) as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:1,
    snapshotVersion:2,selection:{id:'one',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page:page(2,3)} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[{id:'one',version:1,valueCount:1},{id:'two',version:2,valueCount:1}],
    finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:1,createdAt:'2026-10-05T00:00:00.000Z'}]} as never)
  vi.mocked(durableRequest).mockImplementation(async(url)=>url.includes('feedback')?[]:page(2,3))
  vi.mocked(readValues).mockImplementation(async(_id,query)=>query.snapshotVersion===1?page(1,Number(query.feedbackVersion??3),query.feedbackVersion===1?{id:'final'}:null):page(2,3))
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE',} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  expect((await screen.findAllByText(/· Results 1 of 2$/))[0]).toBeVisible()
  const intermediate=()=>screen.getByRole('button',{name:'Open results 1'}).closest('li')!
  await waitFor(()=>expect(intermediate()).toHaveAttribute('aria-current','true'))
  expect(intermediate()).toHaveTextContent('· shown')
  expect(screen.getByLabelText('Finalized reviews')).not.toHaveTextContent('· shown')
  fireEvent.click(screen.getByRole('button',{name:'Open finalized review of results 1'}))
  await waitFor(()=>expect(screen.getByLabelText('Finalized reviews')).toHaveTextContent('· shown'))
  expect(screen.getByLabelText('Finalized reviews').querySelector('[aria-current]')).not.toBeNull()
  expect(intermediate()).not.toHaveAttribute('aria-current')
})

it('says when the shown Extraction is not the document\'s latest, and opens the latest',async()=>{
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'one',schemaRevisionId:'schema-one',
    node:{id:'title',name:'title',type:'string'},modelValue:'Title',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,finalization:null,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
    status:'COMPLETED',values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:1,
    snapshotVersion:1,selection:{id:'one',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  vi.mocked(durableRequest).mockImplementation(async(url)=>url.includes('feedback')?[]:page)
  vi.mocked(readValues).mockResolvedValue(page)
  const onOpenLatest=vi.fn()
  const view=render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE',createdAt:'2026-10-28T10:00:00.000Z'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}} readOnly onOpenLatest={onOpenLatest}/>)
  expect((await screen.findAllByText(/· Extraction .+ · not the latest$/))[0]).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Open latest'}))
  expect(onOpenLatest).toHaveBeenCalledOnce()
  view.rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE',createdAt:'2026-10-28T10:00:00.000Z'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}}/>)
  expect(screen.queryByText(/not the latest/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button',{name:'Open latest'})).not.toBeInTheDocument()
})

it('opens an open value\'s history from its review, read-only too, and offers none without one',async()=>{
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'one',schemaRevisionId:'schema-one',
    node:{id:'title',name:'title',type:'string'},modelValue:'Title',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,finalization:null,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
    status:'COMPLETED',values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:1,
    snapshotVersion:1,selection:{id:'one',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  vi.mocked(durableRequest).mockImplementation(async(url)=>url.includes('feedback')?[]:page)
  vi.mocked(readValues).mockResolvedValue(page)
  const onValueHistory=vi.fn()
  const attempt={extractionId:'extraction',strategy:'ARTICLE',} as ExtractionAttempt
  const view=render(<Results attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}} readOnly onValueHistory={onValueHistory}/>)
  fireEvent.click(await screen.findByRole('button',{name:/To check title/}))
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  fireEvent.click(screen.getByRole('menuitem',{name:'History of this value'}))
  expect(onValueHistory).toHaveBeenCalledExactlyOnceWith('extraction','value','title')
  expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  view.rerender(<Results attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}} readOnly/>)
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  expect(screen.getByRole('menu')).toBeVisible()
  expect(screen.queryByRole('menuitem',{name:'History of this value'})).not.toBeInTheDocument()
})

it('says how far the review is in one line, offers no empty filter, and leaves nothing of a row to a tooltip',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...reviewPage(),reviewCounts:{required:3,toCheck:2,approved:1,edited:0,rejected:0}}} as never)
  const view=render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  const row=await screen.findByRole('button',{name:/To check b Second title/})
  expect(screen.getByText('of 3 checked')).toBeVisible()
  expect(screen.queryByText(/approved ·/)).toBeNull()
  const filters=()=>within(screen.getByRole('group',{name:'Show values'})).getAllByRole('button').map(chip=>chip.textContent)
  expect(filters()).toEqual(['To check','All'])
  expect(view.container.querySelector('[data-result-key] [title]')).toBeNull()
  // The open row has no second way into one by one and no tooltip; what tied the value to its passage waits in a disclosure.
  fireEvent.click(row)
  expect(screen.queryByRole('button',{name:'Review from here'})).toBeNull()
  expect(view.container.querySelector('[data-result-key] [title]')).toBeNull()
  // One by one opens on the value already open, not on the first one to check.
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(await screen.findByRole('heading',{name:'Second title'})).toBeVisible()
})

it('keeps an open draft during snapshot changes and starts a new editor for an explicitly selected model version',async()=>{
  const base={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema-one',
    node:{id:'title',name:'title',type:'string'},modelValue:'Original title',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const oldPage={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},status:'PAUSED',values:[base],total:1,next:null,coverage:{}} as unknown as DurablePage
  const newPage={...oldPage,snapshotVersion:2,values:[{...base,selectionId:'numeric',schemaRevisionId:'schema-two',node:{...base.node,type:'number'},modelValue:42}]} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{extractionId:'extraction',projectId:'project',status:'PAUSED',controlVersion:1,
    snapshotVersion:2,selection:{id:'numeric',ordinal:2},pendingSelection:null,counts:{saved:2,inFlight:0}},page:newPage} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:1},{id:'two',version:2,valueCount:1}]} as never)
  vi.mocked(durableRequest).mockImplementation(async(url,body)=>body?{revision:1,feedbackVersion:0}:url.includes('feedback')?[]:newPage)
  vi.mocked(readValues).mockImplementation(async(_id,query)=>query.snapshotVersion===1?oldPage:newPage)
  const view=render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE',} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  await screen.findByText('Original title')
  fireEvent.click(screen.getByRole('button',{name:/To check title/}))
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Unsaved historical draft'}})
  fireEvent.click(screen.getByRole('button',{name:'Open results 2'}))
  await screen.findByText(/A newer version of this value was saved/)
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Unsaved historical draft')
  fireEvent.click(screen.getByRole('button',{name:/To check title Original title/}))
  fireEvent.click(screen.getByRole('button',{name:/To check title 42/}))
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  expect(screen.getByRole('spinbutton',{name:'Reviewed value'})).toHaveValue(42)
  fireEvent.change(screen.getByRole('spinbutton',{name:'Reviewed value'}),{target:{value:'43'}})
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/value',expect.objectContaining({snapshotVersion:2,value:43,action:'EDITED'})))
  view.unmount()
})

it('shows a durable read failure without rendering a different results implementation',async()=> {
  vi.mocked(readDurable).mockRejectedValue(new Error('Saved results are unavailable.'))
  render(<Results attempt={{extractionId:'extraction'} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={()=>{}}/>)
  expect(await screen.findByRole('alert')).toHaveTextContent('Saved results are unavailable.')
})

it('shows a stopped reader and its Reconnect before an earlier values error',async()=> {
  const reader=createDurableReader({extractionId:'extraction',executionStatus:'PAUSED'} as ExtractionAttempt)
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page:null,pageError:new Error('Request failed (HTTP 502).')} as never)
  render(<Results reader={reader} attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={()=>{}}/>)
  expect(await screen.findByRole('alert')).toHaveTextContent('Request failed (HTTP 502).')
  vi.mocked(readDurable).mockRejectedValue(new ApiRequestError('Not found.',404,'not_found'))
  await act(async()=>{await reader.refresh()})
  expect(await screen.findByRole('button',{name:'Reconnect'})).toBeVisible()
  expect(screen.getByRole('alert')).not.toHaveTextContent('HTTP 502')
  reader.dispose()
})

it('offers Reconnect once its reader stops, and reads again when asked',async()=> {
  vi.mocked(readDurable).mockRejectedValue(new Error('Saved results are unavailable.'))
  render(<Results attempt={{extractionId:'extraction'} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={()=>{}}/>)
  await screen.findByRole('alert')
  const reads=vi.mocked(readDurable).mock.calls.length
  fireEvent.click(screen.getByRole('button',{name:'Reconnect'}))
  await waitFor(()=>expect(vi.mocked(readDurable).mock.calls.length).toBeGreaterThan(reads))
})

it('opens a linked historical correction at its exact result and decision cuts',async()=>{
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'Original',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],
    correction:{revision:2,decision:{action:'EDITED',value:'Historical text correction',included:true,evidence:[]}},historicalCorrection:null}
  const historical={snapshotVersion:1,feedbackVersion:2,reviewCounts:{required:1,toCheck:0,approved:0,edited:1,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const current={...historical,snapshotVersion:3,feedbackVersion:4,values:[{...value,node:{...value.node,type:'number'},modelValue:42,correction:null,historicalCorrection:{extractionId:'extraction',valueId:'value',revision:2,snapshotVersion:1,feedbackVersion:2}}]}
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:3,selection:{id:'numeric',ordinal:2},counts:{saved:1,inFlight:0}},page:current} as never)
  vi.mocked(readValues).mockResolvedValue(historical)
  // The document route parses the saved-correction link's cut and passes it as the explicit initial cut; its value is
  // the workspace's request.
  const selection=createSelectionChannel()
  selection.select('value',true,'extraction')
  render(<Results attempt={{extractionId:'extraction',sourceDocumentId:'source',strategy:'ARTICLE'} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={()=>{}} initialCut={{snapshotVersion:1,feedbackVersion:2}} selection={selection}/>)
  await screen.findByRole('region',{name:'Review title'})
  expect(screen.getAllByText('Historical text correction').length).toBeGreaterThan(0)
  expect(readValues).toHaveBeenCalledWith('extraction',{snapshotVersion:1,feedbackVersion:2},expect.any(AbortSignal))
  expect(screen.getByText(/Showing saved results 1/)).toBeVisible()
  expect(screen.queryByText('42')).toBeNull()
})

it('keeps saying an opened cut could not be read once the latest state arrives',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:3},page:reviewPage(3,4)} as never)
  vi.mocked(readValues).mockRejectedValue(new Error('Choose a committed result and review snapshot.'))
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} initialCut={{snapshotVersion:1,feedbackVersion:2}}
    document={null} currentSchema={null} onEvidence={()=>{}}/>)
  expect(await screen.findByRole('alert')).toHaveTextContent('Choose a committed result and review snapshot.')
  await waitFor(()=>expect(readDurable).toHaveBeenCalled())
  await act(async()=>{await vi.mocked(readDurable).mock.results[0]!.value})
  expect(screen.getByRole('alert')).toHaveTextContent('Choose a committed result and review snapshot.')
  expect(readValues).toHaveBeenCalledOnce()
})

it('acknowledges editing once per inputs edit session and saves the draft under that acknowledgement',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  const selection={id:'selection',ordinal:1,schemaRevisionId:'schema',method:{models:null,settings:{article: REFERENCE_ARTICLE}},resolved:{}}
  const state={projectId:'project',status:'PAUSED',controlVersion:4,snapshotVersion:1,selection,pendingSelection:null,counts:{saved:0,inFlight:0}}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  vi.mocked(durableRequest).mockImplementation(async url=>url.endsWith('/control')?{controlVersion:5}:{})
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={{schemaRevisionId:'newer',revisionNumber:2}} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'More result actions'}))
  vi.mocked(readDurable).mockResolvedValue({state:{...state,controlVersion:5,pendingSelection:selection},page} as never)
  fireEvent.click(screen.getByRole('menuitem',{name:'Change inputs'}))
  const schema=await screen.findByRole('combobox',{name:/Template to use next/})
  for(const value of ['newer','schema','newer'])fireEvent.change(schema,{target:{value}})
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  expect(screen.queryByRole('menuitem',{name:'Change inputs'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Save pending inputs'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/selection',
    {expectedVersion:5,schemaRevisionId:'newer',method:{models:null,settings:{article: REFERENCE_ARTICLE}}}))
  expect(vi.mocked(durableRequest).mock.calls.filter(([url])=>url.endsWith('/control'))).toEqual([
    ['/api/extractions/extraction/durable/control',{id:expect.any(String),expectedVersion:4,action:'editing'}]])
})

it('closes the inputs editor on Cancel, saving nothing, and offers Change inputs again',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  const selection={id:'selection',ordinal:1,schemaRevisionId:'schema',method:{models:null,settings:{article: REFERENCE_ARTICLE}},resolved:{}}
  const state={projectId:'project',status:'PAUSED',controlVersion:4,snapshotVersion:1,selection,pendingSelection:null,counts:{saved:0,inFlight:0}}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  vi.mocked(durableRequest).mockImplementation(async url=>url.endsWith('/control')?{controlVersion:5}:{})
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={{schemaRevisionId:'schema',revisionNumber:1}} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'More result actions'}))
  vi.mocked(readDurable).mockResolvedValue({state:{...state,controlVersion:5},page} as never)
  fireEvent.click(screen.getByRole('menuitem',{name:'Change inputs'}))
  const editor=await screen.findByRole('region',{name:'Revised inputs'})
  fireEvent.click(within(editor).getByRole('button',{name:'Cancel'}))
  expect(screen.queryByRole('region',{name:'Revised inputs'})).toBeNull()
  expect(vi.mocked(durableRequest).mock.calls.some(([url])=>url.endsWith('/selection'))).toBe(false)
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  expect(screen.getByRole('menuitem',{name:'Change inputs'})).toBeInTheDocument()
})

it('keeps the last explicitly selected snapshot when an older selection finishes late',async()=> {
  const value={id:'value',recordId:'document',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue:'New version',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const latest={snapshotVersion:2,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},status:'PAUSED',values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:2,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}}
  let finishOld!:(page:DurablePage)=>void
  vi.mocked(readDurable).mockResolvedValue({state,page:latest} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:1},{id:'two',version:2,valueCount:1}]} as never)
  vi.mocked(durableRequest).mockImplementation(async url=>url.includes('feedback')?[]:latest)
  vi.mocked(readValues).mockImplementation(async(_id,query)=>query.snapshotVersion===1?new Promise(resolve=>{finishOld=resolve}):latest)
  render(<Results attempt={{extractionId:'extraction'} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  fireEvent.click(screen.getByRole('button',{name:'Open results 2'}))
  await act(async()=>finishOld({...latest,snapshotVersion:1,values:[{...latest.values[0],modelValue:'Old version'}]}))
  expect(screen.getByText('New version')).toBeVisible()
  expect(screen.queryByText('Old version')).toBeNull()
})

const reviewValue=(id:string,title:string)=>({id,recordId:'record',fieldId:id,path:['records',0,id],selectionId:'selection',schemaRevisionId:'schema',
  node:{id,name:id,type:'string'},modelValue:title,evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null})
const reviewPage=(snapshotVersion=1,feedbackVersion=0)=>({extractionId:'extraction',snapshotVersion,feedbackVersion,status:'PAUSED',finalization:null,
  reviewCounts:{required:3,toCheck:3,approved:0,edited:0,rejected:0},values:[reviewValue('a','First title'),reviewValue('b','Second title'),reviewValue('c','Third title')],
  total:3,next:null,coverage:{}} as unknown as DurablePage)
const pausedState={extractionId:'extraction',projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
  selection:{id:'selection',ordinal:1},pendingSelection:null,counts:{saved:3,inFlight:0}}

it('shows newly linked Evidence on an already open approved Article title',async()=>{
  const document=decodeParsedDocument(rawDocument),anchor=document.evidence_index.anchors[0]!.anchor_id
  const value={...reviewValue('title','Unit 7'),grounding:'provisional',
    correction:{revision:1,decision:{action:'APPROVED',included:true,evidence:[]}}}
  const link={resultPath:value.path,evidenceAnchorId:anchor,verbatim:true}
  const read=(snapshotVersion:number)=>({state:{...pausedState,status:'RUNNING',snapshotVersion,feedbackVersion:1,counts:{saved:1,inFlight:1}},
    page:{...reviewPage(snapshotVersion,1),status:'RUNNING',total:1,reviewCounts:{required:1,toCheck:0,approved:1,edited:0,rejected:0},
      values:[{...value,links:snapshotVersion===1?[]:[link]}]}}) as never
  const reader=createDurableReader(article),selection=createSelectionChannel()
  vi.mocked(readDurable).mockResolvedValue(read(1))
  render(<Results reader={reader} selection={selection} attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt}
    document={document} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/Approved title Unit 7 unverified/}))
  expect(screen.getByRole('region',{name:'Review title'})).toBeVisible()
  vi.mocked(readDurable).mockResolvedValue(read(2))
  await act(()=>reader.refresh())
  expect(within(screen.getByRole('region',{name:'Review title'})).getByRole('button',{name:/Approved title Unit 7 p\.1/})).toHaveAttribute('aria-expanded','true')
  expect(selection.snapshot().marks?.savedLinks).toEqual([{key:'title',link}])
  vi.mocked(durableRequest).mockResolvedValueOnce({corrections:[]}).mockImplementationOnce(()=>new Promise(()=>{}))
  fireEvent.click(screen.getByRole('button',{name:'Undo'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/title',
    expect.objectContaining({snapshotVersion:2,expectedRevision:1,action:'PENDING'})))
})

it('names the unavailable support check when the other checks assessed the value', async () => {
  const page = reviewPage()
  const saved = page.values[0]!
  const path = saved.path
  saved.check = {protocol: 2, judgments: [
    {technique: 'token', path, status: 'ok', label: 1},
    {technique: 'embedding', path, status: 'ok', label: 1},
  ], support: {protocol: 1, model: {}, judgments: [{path, status: 'unavailable', label: null}]}}
  vi.mocked(readDurable).mockResolvedValue({state: pausedState, page} as never)
  render(<Results attempt={{extractionId: 'extraction', strategy: 'CATALOG'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={() => {}} />)
  expect(await screen.findByText('The automatic support check could not run for 1 value. That says nothing about it.')).toBeVisible()
})

function readTitle(snapshotVersion: number, title: string, uncertain?: boolean, assessmentVersion = 0) {
  const path = ['records', 0, 'title']
  return {
    state: {...pausedState, snapshotVersion, assessmentVersion, counts: {saved: 1, inFlight: 0}},
    page: {...reviewPage(snapshotVersion), assessmentVersion, total: 1, reviewCounts: {required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0}, values: [{
      ...reviewValue('title', title), grounding: 'grounded', links: [{resultPath: path, evidenceAnchorId: 'anchor', verbatim: true}],
      check: uncertain === undefined ? undefined : {protocol: 2, judgments: [{technique: 'token', path, status: 'ok', label: uncertain ? 0 : 1}]},
    }]},
  } as never
}

it.each([false, true])('keeps the open snapshot’s token assessment when its value changes (originally flagged: %s)', async flagged => {
  vi.mocked(readDurable).mockResolvedValue(readTitle(1, 'Old title', flagged))
  const reader = createDurableReader(article)
  render(<Results reader={reader} attempt={article} document={null} currentSchema={null} onEvidence={() => {}} />)
  fireEvent.click(await screen.findByRole('button', {name: 'Review one by one'}))
  const card = within(screen.getByRole('region', {name: 'Review title'}))
  expect(card.getByRole('heading', {name: 'Old title'})).toBeVisible()
  vi.mocked(readDurable).mockResolvedValue(readTitle(2, 'New title', !flagged))
  await act(async () => { await reader.refresh() })
  expect(card.getByText(/A newer version of this value was saved/)).toBeVisible()
  expect(card.getByRole('heading', {name: 'Old title'})).toBeVisible()
  if (flagged) expect(card.getByText('Uncertain model reading.')).toBeVisible()
  else expect(card.queryByText('Uncertain model reading.')).toBeNull()
})

it.each([1, 2])('keeps a late assessment and open draft when results %i arrive', async version => {
  vi.mocked(readDurable).mockResolvedValue(readTitle(1, 'Old title'))
  const reader = createDurableReader(article)
  render(<Results reader={reader} attempt={article} document={null} currentSchema={null} onEvidence={() => {}} />)
  fireEvent.click(await screen.findByRole('button', {name: 'Review one by one'}))
  const card = within(screen.getByRole('region', {name: 'Review title'}))
  fireEvent.click(card.getByRole('button', {name: /^Edit/}))
  fireEvent.change(card.getByRole('textbox', {name: 'Reviewed value'}), {target: {value: 'Unsaved draft'}})
  expect(card.queryByText('Uncertain model reading.')).toBeNull()
  vi.mocked(readDurable).mockResolvedValue(readTitle(1, 'Old title', true, 1))
  await act(async () => { await reader.refresh() })
  expect(card.getByText('Uncertain model reading.')).toBeVisible()
  // A read can omit a check. A new snapshot can have a different judgment for the same value ID.
  vi.mocked(readDurable).mockResolvedValue(version === 1
    ? readTitle(1, 'Old title', undefined, 1) : readTitle(2, 'New title', false, 2))
  await act(async () => { await reader.refresh() })
  expect(card.getByRole('textbox', {name: 'Reviewed value'})).toHaveValue('Unsaved draft')
  fireEvent.click(card.getByRole('button', {name: 'Cancel'}))
  expect(card.getByRole('heading', {name: 'Old title'})).toBeVisible()
  expect(card.getByText('Uncertain model reading.')).toBeVisible()
})

it.each(['ARTICLE', 'CATALOG'] as const)('reviews ungrounded true and false values before explicitly saving the %s review (#161)', async strategy => {
  const bool = (id: string, modelValue: boolean): DurablePage['values'][number] => ({...reviewValue(id, ''),
    node: {id, name: id, type: 'boolean'}, modelValue, grounding: 'ungrounded', processing: 'saved', correctionCompatibility: 'compatible'})
  const painted = bool('painted', true), leather = bool('leather_material', false)
  let page: DurablePage = {...reviewPage(), values: [painted, leather], total: 2,
    reviewCounts: {required: 2, toCheck: 2, approved: 0, edited: 0, rejected: 0}}
  const state = {...pausedState, status: 'COMPLETED'}
  vi.mocked(readDurable).mockImplementation(async () => ({state, page}) as never)
  vi.mocked(durableRequest).mockImplementation(async () => ({revision: 1, feedbackVersion: page.feedbackVersion}))
  render(<Results attempt={{extractionId: 'extraction', strategy} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={() => {}} />)
  expect(await screen.findByRole('button', {name: /To check leather material false/})).toBeVisible()
  expect(screen.getByRole('button', {name: /To check painted true/})).toBeVisible()
  expect(screen.queryByRole('button', {name: 'Mark as reviewed'})).toBeNull()
  fireEvent.click(screen.getByRole('button', {name: /To check leather material/}))
  expect(within(screen.getByRole('region', {name: 'Review leather material'})).getByText('Source not found')).toBeVisible()
  fireEvent.click(screen.getByRole('button', {name: 'Edit'}))
  expect(screen.getByRole('combobox', {name: 'Reviewed value'})).toHaveValue('false')
  fireEvent.change(screen.getByRole('combobox', {name: 'Reviewed value'}), {target: {value: 'true'}})
  page = {...page, feedbackVersion: 1, values: [painted, {...leather, correction: {revision: 1,
    decision: {action: 'EDITED', value: true, included: true, evidence: []}}}],
    reviewCounts: {required: 2, toCheck: 1, approved: 0, edited: 1, rejected: 0}}
  fireEvent.click(screen.getByRole('button', {name: 'Save edit'}))
  await waitFor(() => expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/leather_material',
    {expectedRevision: 0, snapshotVersion: 1, action: 'EDITED', value: true, included: true, evidence: []}))
  expect(await screen.findByRole('button', {name: /Edited leather material true/})).toBeVisible()
  expect(screen.queryByRole('button', {name: 'Mark as reviewed'})).toBeNull()
  fireEvent.click(screen.getByRole('button', {name: /To check painted/}))
  page = {...page, feedbackVersion: 2, values: [{...painted, correction: {revision: 1,
    decision: {action: 'APPROVED', value: true, included: false, evidence: []}}}, page.values[1]!],
    reviewCounts: {required: 2, toCheck: 0, approved: 1, edited: 1, rejected: 0}}
  fireEvent.click(screen.getByRole('button', {name: 'Approve'}))
  // The last value checked here: a dialog asks to save the review, which is saved only when chosen.
  const ask = await screen.findByRole('dialog', {name: 'All values checked'})
  expect(durableRequest).not.toHaveBeenCalledWith(expect.stringMatching(/finalize$/), expect.anything())
  // After Not yet, the researcher can still use Mark as reviewed in the header.
  fireEvent.click(within(ask).getByRole('button', {name: 'Not yet'}))
  expect(screen.queryByRole('dialog', {name: 'All values checked'})).toBeNull()
  vi.mocked(readValues).mockResolvedValue({...page, finalization: {id: 'saved', snapshotVersion: 1, feedbackVersion: 2}} as never)
  fireEvent.click(screen.getByRole('button', {name: 'Mark as reviewed'}))
  await waitFor(() => expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/finalize', {snapshotVersion: 1, feedbackVersion: 2}))
  expect(await screen.findByText('Marked as reviewed.')).toBeVisible()
})

it('offers to save the review and open the next document once the last value is checked, and opens it once saved', async () => {
  const title = {...reviewValue('title', 'First title'), correctionCompatibility: 'compatible'} as unknown as DurablePage['values'][number]
  let page: DurablePage = {...reviewPage(), values: [title], total: 1, reviewCounts: {required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0}}
  vi.mocked(readDurable).mockImplementation(async () => ({state: {...pausedState, status: 'COMPLETED'}, page}) as never)
  vi.mocked(durableRequest).mockImplementation(async () => ({revision: 1, feedbackVersion: page.feedbackVersion}))
  const open = vi.fn()
  render(<Results attempt={{extractionId: 'extraction', strategy: 'ARTICLE'} as ExtractionAttempt} document={null}
    currentSchema={null} onEvidence={() => {}} nextReview={{name: 'b.pdf', open}} />)
  // Nothing left to check when it opens would ask nothing: only checking the last value here does.
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(await screen.findByRole('button', {name: /To check title/}))
  page = {...page, feedbackVersion: 1, values: [{...title, correction: {revision: 1, decision: {action: 'APPROVED', value: 'First title', included: false, evidence: []}}}],
    reviewCounts: {required: 1, toCheck: 0, approved: 1, edited: 0, rejected: 0}}
  fireEvent.click(screen.getByRole('button', {name: 'Approve'}))
  const ask = await screen.findByRole('dialog', {name: 'All values checked'})
  expect(within(ask).getByText('Mark this document as reviewed?')).toBeVisible()
  vi.mocked(readValues).mockResolvedValue({...page, finalization: {id: 'saved', snapshotVersion: 1, feedbackVersion: 1}} as never)
  fireEvent.click(within(ask).getByRole('button', {name: 'Yes, and open b.pdf'}))
  await waitFor(() => expect(open).toHaveBeenCalledOnce())
  expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/finalize', {snapshotVersion: 1, feedbackVersion: 1})
  expect(screen.queryByRole('dialog', {name: 'All values checked'})).toBeNull()
})

it.each(['ARTICLE','CATALOG'] as const)('keeps the only unchecked value reachable when entering one-by-one from an open %s row',async(strategy)=>{
  const page={...reviewPage(),values:[reviewValue('title','Article title')],total:1,
    reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  render(<Results attempt={{extractionId:'extraction',strategy} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/To check title/}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('img',{name:/1 to check/})).toBeVisible()
  expect(screen.queryByText(/All saved values are checked/)).toBeNull()
  expect(screen.getByRole('region',{name:'Review title'})).toBeVisible()
  expect(screen.getByRole('button',{name:/Approve and next/})).toBeEnabled()
})

it('fills in a value the model found nothing for, offers no Approve or Reject for it, and shows it edited after',async()=>{
  const year={...reviewValue('year',''),node:{id:'year',name:'year',type:'integer'},modelValue:null,processing:'absent'}
  const page={...reviewPage(),values:[year],total:1,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0}} as unknown as DurablePage
  const state={...pausedState,status:'COMPLETED'}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:true})
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/^No value year/}))
  expect(screen.queryByRole('button',{name:/^Approve/})).toBeNull()
  expect(screen.queryByRole('button',{name:'Reject'})).toBeNull()
  expect(screen.queryByText('Not reviewed, exported as extracted.')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Fill in year'}))
  fireEvent.change(screen.getByRole('spinbutton',{name:'Reviewed value'}),{target:{value:'1852'}})
  const filled={...year,correction:{revision:1,decision:{action:'EDITED',value:1852,evidence:[],included:true}}}
  vi.mocked(readDurable).mockResolvedValue({state,page:{...page,feedbackVersion:1,values:[filled]}} as never)
  fireEvent.click(screen.getByRole('button',{name:'Save value'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith(expect.stringContaining('/values/year'),
    expect.objectContaining({action:'EDITED',value:1852,expectedRevision:0,snapshotVersion:1})))
  fireEvent.click(await screen.findByRole('button',{name:/^Edited year/}))
  expect(screen.getByText('Filled in by you')).toBeVisible()
  expect(screen.getByRole('button',{name:'Undo'})).toBeEnabled()
})

it('offers the unchecked list after saving and undoing an edit, then cancelling an invalid edit',async()=>{
  const samples={...reviewValue('samples',''),node:{id:'samples',name:'samples',type:'array',children:[
    {id:'specimen',name:'specimen',type:'string'},
    {id:'strength',name:'tensile_strength_mpa',type:'number'},
    {id:'density',name:'density_g_cm3',type:'number'},
  ]},modelValue:[{specimen:'Redwood',tensile_strength_mpa:10,density_g_cm3:2},{specimen:'Willow',tensile_strength_mpa:20,density_g_cm3:3}]}
  const title={...reviewValue('title','Article title'),correction:{revision:1,decision:{action:'APPROVED',value:'Article title',evidence:[]}}}
  const page={...reviewPage(),values:[title,samples],total:2,reviewCounts:{required:2,toCheck:1,approved:1,edited:0,rejected:0}} as unknown as DurablePage
  const state={...pausedState,status:'COMPLETED'}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/^To check samples (?!›)/}))
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  const edited=samples.modelValue.map((value,index)=>index===0?{...value,tensile_strength_mpa:11}:value)
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:JSON.stringify(edited)}})
  const saved={...page,feedbackVersion:1,values:[title,{...samples,correction:{revision:1,decision:{action:'EDITED',value:edited,evidence:[]}}}],
    reviewCounts:{required:2,toCheck:0,approved:1,edited:1,rejected:0}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state,page:saved} as never)
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  fireEvent.click(await screen.findByRole('button',{name:/Edited samples/}))
  vi.mocked(durableRequest).mockImplementation((async(path:string)=>path.endsWith('/history')?{corrections:[]}:{id:'undo',revision:2,feedbackVersion:2,included:false}) as never)
  vi.mocked(readDurable).mockResolvedValue({state,page:{...page,feedbackVersion:2,values:[title,{...samples,correction:{revision:2,decision:{action:'PENDING',value:samples.modelValue,included:false,evidence:[]}}}]}} as never)
  fireEvent.click(screen.getByRole('button',{name:'Undo'}))
  fireEvent.click(await screen.findByRole('button',{name:/^To check samples (?!›)/}))
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:JSON.stringify([{...samples.modelValue[0],tensile_strength_mpa:'invalid'},samples.modelValue[1]])}})
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  expect(screen.getByRole('alert')).toHaveTextContent('The value does not fit its producing field.')
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('img',{name:/1 approved, 0 edited, 0 rejected, 1 to check/})).toBeVisible()
  expect(screen.queryByText(/All saved values are checked/)).toBeNull()
  const samplesReview=screen.getByRole('region',{name:'Review samples'})
  expect(samplesReview).toBeVisible()
  expect(within(samplesReview).getByRole('button',{name:'Approve and next'})).toBeEnabled()
  // The restored cell itself: Up next may say the same value.
  expect(within(within(samplesReview).getByRole('list',{name:'samples'})).getByText('10')).toBeVisible()
})

it('reveals and scrolls shared Evidence in a collapsed record through a filter, without moving the source or scrolling on refresh',async()=>{
  const page=reviewPage(),parsedDocument=decodeParsedDocument(rawDocument),anchor=parsedDocument.evidence_index.anchors[0]!.anchor_id
  page.values=page.values.map((value,index)=>({...value,recordId:index===0?'first':'second',path:['records',index===0?0:1,value.id],
    links:index===0?[]:[{evidenceAnchorId:anchor,resultPath:['records',1,value.id],precision:'segment'}]})) as never
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  const selection=createSelectionChannel(),onEvidence=vi.fn()
  const reader=createDurableReader({extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt)
  const view=render(<Results reader={reader} attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt}
    document={parsedDocument} currentSchema={null} onEvidence={onEvidence} selection={selection}/>)
  const record=await screen.findByRole('button',{name:/Record 2/})
  expect(record).toHaveAttribute('aria-expanded','false')
  fireEvent.change(screen.getByRole('combobox',{name:'Show'}),{target:{value:'approved'}})
  const container=view.container.querySelector<HTMLElement>('.overflow-y-auto')!
  container.scrollTo=vi.fn()
  const original=HTMLElement.prototype.getBoundingClientRect
  const geometry=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
    if(this===container)return new DOMRect(800,60,330,580)
    if(this.dataset.resultKey==='b')return new DOMRect(810,1500,310,200)
    return original.call(this)
  })
  try {
    const linkedKeys=['b','c']
    act(()=>{selection.select('b',false,'extraction',linkedKeys)})
    expect(record).toHaveAttribute('aria-expanded','true')
    expect(screen.getByRole('region',{name:'Review b'})).toBeVisible()
    expect(screen.getByRole('button',{name:/To check c Third title/})).toBeVisible()
    expect(view.container.querySelectorAll('[data-evidence-linked]')).toHaveLength(2)
    expect(container.scrollTo).toHaveBeenCalledExactlyOnceWith({top:1250,left:0,behavior:'auto'})
    expect(screen.getByRole('button',{name:/To check b Second title/})).toHaveFocus()
    expect(onEvidence).not.toHaveBeenCalled()
    await act(async()=>reader.refresh())
    expect(container.scrollTo).toHaveBeenCalledOnce()
    act(()=>{selection.select('b',false,'extraction',linkedKeys)})
    expect(container.scrollTo).toHaveBeenCalledTimes(2)
    fireEvent.click(record)
    expect(record).toHaveAttribute('aria-expanded','false')
  } finally {geometry.mockRestore()}
})

it('lights the rows of values hovered on the page, a collapsed record\'s header for its own, and says which row is under the pointer',async()=>{
  const page=reviewPage()
  page.values=page.values.map((value,index)=>({...value,recordId:index===0?'first':'second',path:['records',index===0?0:1,value.id],
    links:index===0?[]:[{evidenceAnchorId:'anchor',resultPath:['records',1,value.id],verbatim:true}]})) as never
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  const selection=createSelectionChannel()
  const view=render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt}
    document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  const record=await screen.findByRole('button',{name:/Record 2/})
  expect(record).toHaveAttribute('aria-expanded','false')
  const row=screen.getByRole('button',{name:/To check a First title/})
  act(()=>selection.hover(['b']))
  expect(record).toHaveClass('hovered')
  expect(view.container.querySelectorAll('.hovered')).toHaveLength(1)
  act(()=>selection.hover(['a']))
  expect(row.closest('[data-result-key]')).toHaveClass('hovered')
  expect(record).not.toHaveClass('hovered')
  act(()=>selection.hover(null))
  // A row that scrolls in under a still pointer gets `mouseover` and no `mousemove`: it is not lit.
  fireEvent.mouseOver(row)
  expect(selection.snapshot().hover).toBeNull()
  fireEvent.mouseMove(row)
  expect(selection.snapshot().hover).toEqual(['a'])
  fireEvent.mouseMove(record)
  expect(selection.snapshot().hover).toBeNull()
  fireEvent.mouseMove(row)
  view.unmount()
  expect(selection.snapshot().hover).toBeNull()
})

it('polls a paused run only while the server is to resume it, then reads it on return or every 30 s, and polls once it resumes',async()=> {
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,pendingResume:true},page:reviewPage()} as never)
  const attempt={extractionId:'extraction',strategy:'ARTICLE',executionStatus:'PAUSED'} as ExtractionAttempt,reader=createDurableReader(attempt)
  const tick=()=>act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
  vi.useFakeTimers()
  try {
    await act(async()=>{render(<Results reader={reader} attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)})
    await tick()
    expect(readDurable).toHaveBeenCalledTimes(2)
    vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,pendingResume:false},page:reviewPage()} as never)
    await tick();await tick();await tick()
    expect(readDurable).toHaveBeenCalledTimes(3)
    await act(async()=>{fireEvent.focus(window)})
    expect(readDurable).toHaveBeenCalledTimes(4)
    await act(async()=>{await vi.advanceTimersByTimeAsync(30_000)})
    expect(readDurable).toHaveBeenCalledTimes(5)
    vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,status:'RUNNING',pendingResume:false},page:reviewPage()} as never)
    // Resume's answer reads it again at once.
    await act(async()=>{await reader.refresh()})
    const resumed=vi.mocked(readDurable).mock.calls.length
    await tick()
    expect(readDurable).toHaveBeenCalledTimes(resumed+1)
  } finally {vi.useRealTimers()}
})

it('moves to the next value once a decision is saved, and a late read never replaces a newer selection or its draft',async()=> {
  const page=reviewPage(),reload=Promise.withResolvers<{state:typeof pausedState;page:DurablePage}>()
  const parsedDocument=decodeParsedDocument(rawDocument),anchor=parsedDocument.evidence_index.anchors[0]!.anchor_id
  // C is linked, so the document marks name it: a mark selects it through the channel.
  page.values[2]={...page.values[2],links:[{evidenceAnchorId:anchor,resultPath:['records',0,'c'],precision:'segment'}]} as never
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page} as never).mockReturnValue(reload.promise as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:false})
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={parsedDocument} currentSchema={null}
    onEvidence={()=>{}} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.keyDown(screen.getByRole('heading',{name:'First title'}),{key:'a'})
  expect(await screen.findByRole('heading',{name:'Second title'})).toBeVisible()
  act(()=>{selection.select('c',false,'extraction')})
  fireEvent.click(screen.getByRole('button',{name:/^Edit/}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Keep this unsaved draft'}})
  const saved={...reviewPage(1,1),values:page.values.map((value,index)=>index===0?{...value,correction:{revision:1,decision:{action:'APPROVED'}}}:value)} as never as DurablePage
  saved.reviewCounts={required:3,toCheck:2,approved:1,edited:0,rejected:0}
  await act(async()=>reload.resolve({state:pausedState,page:saved}))
  expect(screen.getByRole('region',{name:'Review c'})).toBeVisible()
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Keep this unsaved draft')
  expect(screen.queryByRole('heading',{name:'Second title'})).toBeNull()
})

it('saves the review of the latest results once nothing is left to check',async()=> {
  const page={...reviewPage(1,1),reviewCounts:{required:3,toCheck:0,approved:3,edited:0,rejected:0}} as DurablePage
  page.values=page.values.map(value=>({...value,correction:{revision:1,feedbackVersion:1,decision:{action:'APPROVED'}}} as never))
  const latest={...page,feedbackVersion:2,reviewCounts:{required:3,toCheck:0,approved:2,edited:1,rejected:0},
    values:page.values.map((value,index)=>index===1?{...value,correction:{revision:2,feedbackVersion:2,decision:{action:'EDITED',value:'Correction from another session'}}}:value)} as never as DurablePage
  let marked=false
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page} as never).mockImplementation(async()=>({state:{...pausedState,feedbackVersion:2},
    page:marked?{...latest,finalization:{id:'final',snapshotVersion:1,feedbackVersion:2}}:latest}) as never)
  vi.mocked(durableRequest).mockImplementation((async(url:string)=>{if(url.endsWith('/finalize'))marked=true;return {}}) as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  expect(await screen.findByRole('button',{name:'Mark as reviewed'})).toBeVisible()
  // A settled view is read again when the researcher comes back to it: another session's correction shows, and saving
  // names the decisions shown.
  await waitFor(()=>{fireEvent.focus(window);expect(readDurable).toHaveBeenCalledTimes(2)})
  expect(await screen.findByText('Correction from another session')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Mark as reviewed'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/finalize',{snapshotVersion:1,feedbackVersion:2}))
  expect(await screen.findByText('Marked as reviewed.')).toBeVisible()
  // The latest results stay shown, editable, now reviewed: no view-only copy of the marked cut opens.
  expect(await screen.findByText(/checked · reviewed/)).toBeVisible()
  expect(screen.queryByRole('button',{name:'Mark as reviewed'})).toBeNull()
  expect(readValues).not.toHaveBeenCalled()
  expect(screen.queryByText(/Showing saved results/)).toBeNull()
})

it('keeps a review another document\'s correction leaves as it was, and asks to mark it again once a value here changes',async()=> {
  const page={...reviewPage(1,3),reviewCounts:{required:3,toCheck:0,approved:3,edited:0,rejected:0},
    review:{id:'final',snapshotVersion:1,feedbackVersion:2,createdAt:'2026-11-25T09:00:00.000Z',changed:false}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page} as never)
    .mockResolvedValue({state:pausedState,page:{...page,feedbackVersion:4,review:{...page.review!,changed:true}}} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  expect(await screen.findByText(/checked · reviewed/)).toBeVisible()
  expect(screen.queryByRole('button',{name:'Mark as reviewed'})).toBeNull()
  await waitFor(()=>{fireEvent.focus(window);expect(readDurable).toHaveBeenCalledTimes(2)})
  expect(await screen.findByText(/checked · changed after review/)).toBeVisible()
  expect(screen.getByRole('button',{name:'Mark as reviewed'})).toBeVisible()
})

it('shows reviewed on a non-latest snapshot banner when only another document changed, and clears it once this extraction changes',async()=> {
  const current={...reviewPage(2,3)}
  const unchanged={...reviewPage(1,3),reviewCounts:{required:3,toCheck:0,approved:3,edited:0,rejected:0},
    review:{id:'final',snapshotVersion:1,feedbackVersion:2,createdAt:'2026-11-25T09:00:00.000Z',changed:false}} as unknown as DurablePage
  const changed={...unchanged,feedbackVersion:4,review:{id:'final',snapshotVersion:1,feedbackVersion:2,createdAt:'2026-11-25T09:00:00.000Z',changed:true}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2,feedbackVersion:4},page:current} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:3},{id:'two',version:2,valueCount:3}]} as never)
  vi.mocked(readValues).mockResolvedValueOnce(unchanged).mockResolvedValueOnce(changed)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}
    historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  expect(await screen.findByText(/Showing saved results 1 · reviewed/)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Open results 1'}))
  expect(await screen.findByText(/checked · changed after review/)).toBeVisible()
  expect(screen.getByText(/Showing saved results 1\./)).toBeVisible()
  expect(screen.queryByText(/Showing saved results 1 · reviewed/)).toBeNull()
})

it('keeps a cut the researcher opens while the review is being saved',async()=> {
  const page={...reviewPage(2,1),reviewCounts:{required:3,toCheck:0,approved:3,edited:0,rejected:0}} as DurablePage
  const finalized=Promise.withResolvers<unknown>(),onReviewFinalized=vi.fn()
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:3},{id:'two',version:2,valueCount:3}]} as never)
  vi.mocked(durableRequest).mockImplementation((async(url:string)=>url.endsWith('/finalize')?finalized.promise:[]) as never)
  vi.mocked(readValues).mockImplementation(async(_id,query)=>query.snapshotVersion===1?reviewPage(1,1):{...page,finalization:{id:'final',snapshotVersion:2,feedbackVersion:1}} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}
    onReviewFinalized={onReviewFinalized} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Mark as reviewed'}))
  openDetails(await screen.findByText('This extraction'))
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  expect(await screen.findByText(/Showing saved results 1/)).toBeVisible()
  const reads=vi.mocked(readDurable).mock.calls.length
  await act(async()=>finalized.resolve({}))
  expect(await screen.findByText('Marked as reviewed.')).toBeVisible()
  expect(onReviewFinalized).toHaveBeenCalledOnce()
  expect(screen.getByText(/Showing saved results 1/)).toBeVisible()
  expect(readValues).toHaveBeenCalledOnce()
  // Reading the finalized version again keeps Mark as reviewed hidden.
  await waitFor(()=>expect(vi.mocked(readDurable).mock.calls.length).toBeGreaterThan(reads))
})

it('updates the live rail and JSON export to reviewed immediately after Mark as reviewed without reload',async()=>{
  const actualApi=await vi.importActual<typeof import('./durableExtractionApi')>('./durableExtractionApi')
  vi.mocked(readDurable).mockImplementation(actualApi.readDurable)
  vi.mocked(durableRequest).mockImplementation(actualApi.durableRequest)
  let downloaded:Blob|null=null
  vi.spyOn(URL,'createObjectURL').mockImplementation((blob:Blob|MediaSource)=>{downloaded=blob as Blob;return 'blob:mock'})
  vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{})
  const clickSpy=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{})
  let finalized=false
  const baseValue={id:'doc-id',recordId:'record-1',fieldId:'doc_id',path:['records',0,'doc_id'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'doc_id',name:'doc_id',type:'string'},modelValue:'SUR-1',evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],
    correction:{revision:1,feedbackVersion:11,decision:{action:'APPROVED' as const}},historicalCorrection:null}
  const basePage={extractionId:'extraction',snapshotVersion:3,feedbackVersion:11,assessmentVersion:0,status:'COMPLETED',
    reviewCounts:{required:1,toCheck:0,approved:1,edited:0,rejected:0},values:[baseValue],total:1,next:null,coverage:{},finalization:null,review:null}
  vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request)=>{
    const url=String(input)
    if(url==='/api/extractions/extraction/durable')return Response.json({
      protocol:1,projectId:'project',extractionId:'extraction',strategy:'ARTICLE',status:'COMPLETED',controlVersion:1,pendingResume:false,
      selection:{id:'original',ordinal:1,schemaTree:{recordDescription:'Doc',schemaNodes:[baseValue.node]},resolved:{startPage:null}},
      pendingSelection:null,schemaRevisions:[],source:{},sourceRevisionId:'source-rev',snapshotVersion:3,assessmentVersion:0,assessmentAwaited:false,
      feedbackVersion:11,latestFinalization:finalized?{id:'final-1',feedbackVersion:11}:null,counts:{inFlight:0,saved:1,pending:0},failure:null,records:null,recordsFinal:true,reading:[],attempt:null,
    })
    if(url.startsWith('/api/extractions/extraction/durable/values'))return Response.json({
      ...basePage,finalization:finalized?{id:'final-1',snapshotVersion:3,feedbackVersion:11,createdAt:'2026-11-30T15:00:00.000Z'}:null,
    })
    if(url==='/api/extractions/extraction/durable/finalize'){finalized=true;return Response.json({snapshotVersion:3,feedbackVersion:11,decisionDigest:'digest'})}
    return Response.json([])
  }))
  try {
    render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE',sourceDocumentId:'doc'} as ExtractionAttempt} document={null} currentSchema={null} sourceDocumentName="article-long.pdf" onEvidence={()=>{}}/>)
    fireEvent.click(await screen.findByRole('button',{name:'Mark as reviewed'}))
    expect(await screen.findByText('Marked as reviewed.')).toBeVisible()
    expect(screen.getByText('Reviewed')).toBeVisible()
    expect(screen.getByText(/checked · reviewed/)).toBeVisible()
    expect(screen.queryByRole('button',{name:'Mark as reviewed'})).toBeNull()
    fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
    fireEvent.click(screen.getByRole('menuitem',{name:'Export…'}))
    fireEvent.click(screen.getByRole('button',{name:'JSON file'}))
    await waitFor(()=>expect(clickSpy).toHaveBeenCalled())
    expect(JSON.parse(await downloaded!.text())).toMatchObject({resultsVersion:3,decisionsVersion:11,reviewed:true})
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})

it('hides live pending controls and input commands on a named cut until returning to live results', async () => {
  const historical={...reviewPage(1,2),finalization:{id:'final',snapshotVersion:1,feedbackVersion:2,createdAt:'2026-10-05T09:00:00.000Z'}}
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:3,pendingSelection:{id:'pending'}},page:reviewPage(3,4)} as never)
  vi.mocked(readValues).mockResolvedValue(historical)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt}
    initialCut={{snapshotVersion:1,feedbackVersion:2}} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  await screen.findByText(/Showing saved results 1/)
  expect(screen.queryByRole('button',{name:'Apply changes'})).toBeNull()
  expect(screen.queryByRole('button',{name:'Discard changes'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  expect(screen.queryByRole('menuitem',{name:'Change inputs'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  fireEvent.click(screen.getByRole('button',{name:'Show the latest results'}))
  expect(await screen.findByRole('button',{name:'Discard changes'})).toBeVisible()
  expect(screen.getByRole('button',{name:'Apply changes'})).toBeVisible()
})

it('names and finalizes an older decision pair once without allowing value edits or marking the live pair', async () => {
  const cut = { snapshotVersion: 1, feedbackVersion: 2 }
  const older = { ...reviewPage(1, 2), reviewCounts: { required: 3, toCheck: 0, approved: 3, edited: 0, rejected: 0 } }
  vi.mocked(readDurable).mockResolvedValue({ state: { ...pausedState, feedbackVersion: 4 }, page: reviewPage(1, 4) } as never)
  vi.mocked(readValues).mockResolvedValueOnce(older).mockResolvedValue({
    ...older, finalization: { ...cut, id: 'named', createdAt: '2026-10-05T09:00:00.000Z' },
  })
  vi.mocked(durableRequest).mockResolvedValue({})
  render(<Results attempt={article} initialCut={cut} document={null} currentSchema={null} onEvidence={() => {}} />)
  expect(await screen.findByText('Results 1 · decisions 2 · values locked.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Review one by one' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Mark as reviewed' }))
  expect(await screen.findByText('Saved review, view only.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Mark as reviewed' })).toBeNull()
  expect(durableRequest).toHaveBeenCalledExactlyOnceWith('/api/extractions/extraction/durable/finalize', cut)
})

it('opens an explicit finalized cut and names the later live work beside it',async()=> {
  const current={...reviewPage(3,4)},historical={...reviewPage(1,2),finalization:{id:'final',snapshotVersion:1,feedbackVersion:2,createdAt:'2026-10-05T09:00:00.000Z'}}
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:3},page:current} as never)
  vi.mocked(readValues).mockResolvedValue(historical)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} initialCut={{snapshotVersion:1,feedbackVersion:2}}
    document={null} currentSchema={null} onEvidence={()=>{}} readOnly/>)
  expect(await screen.findByText(/checked · reviewed/)).toBeVisible()
  expect(readValues).toHaveBeenCalledWith('extraction',{snapshotVersion:1,feedbackVersion:2},expect.any(AbortSignal))
  expect(screen.getByText(/Showing saved results 1 · reviewed/)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Show the latest results'}))
  expect(screen.queryByText(/Showing saved results/)).toBeNull()
})

it('opens the live cut when no explicit cut is named',async()=> {
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:3},page:reviewPage(3,4)} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} readOnly/>)
  expect(await screen.findByText('First title')).toBeVisible()
  expect(screen.queryByText(/Showing saved results/)).toBeNull()
  expect(readValues).not.toHaveBeenCalled()
})

it('opens a settled catalogue at its first record to check and at the linked value, and keeps a toggle',async()=>{
  const value=(record:number,modelValue:string|null)=>({id:`r${record}:title`,recordId:`r${record}`,fieldId:'title',path:['records',record,'title'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'title',name:'title',type:'string'},modelValue,evidence:[],links:[],grounding:modelValue===null?'provisional':'ungrounded',processing:modelValue===null?'absent':'saved',lineage:[],correction:null,historicalCorrection:null})
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:3,toCheck:3,approved:0,edited:0,rejected:0},
    values:[value(0,null),value(1,'Second'),value(2,'Third'),value(3,'Fourth')],total:4,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'FAILED',controlVersion:1,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[{id:'title',name:'title',type:'string'}]},resolved:{startPage:null}},pendingSelection:null,
    counts:{saved:4,inFlight:0},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const attempt={extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt,reader=createDurableReader(attempt),selection=createSelectionChannel()
  selection.select('r3:title',true,'extraction')
  render(<Results reader={reader} attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  const header=(record:number)=>within(screen.getByRole('region',{name:new RegExp(`^Record ${record},`)})).getAllByRole('button')[0]!
  await waitFor(()=>expect(header(4)).toHaveAttribute('aria-expanded','true'))
  expect(header(1)).toHaveAttribute('aria-expanded','false')
  expect(header(2)).toHaveAttribute('aria-expanded','true')
  expect(header(3)).toHaveAttribute('aria-expanded','false')
  fireEvent.click(header(3))
  fireEvent.click(header(2))
  expect(header(3)).toHaveAttribute('aria-expanded','true')
  expect(header(2)).toHaveAttribute('aria-expanded','false')
  // Reviewing a value in a record the researcher opened keeps it open after the review moves on.
  fireEvent.click(screen.getByRole('button',{name:/title Third/}))
  fireEvent.click(header(2))
  fireEvent.click(screen.getByRole('button',{name:/title Second/}))
  expect(header(3)).toHaveAttribute('aria-expanded','true')
  // A retried run reads again, so its records open as they are read.
  vi.mocked(readDurable).mockResolvedValue({state:{...state,status:'RUNNING',controlVersion:2},page} as never)
  await act(async()=>{await reader.refresh()})
  await waitFor(()=>expect(header(1)).toHaveAttribute('aria-expanded','true'))
})

const disagreementSelection='11111111-1111-4111-8111-111111111111'
const disagreementAlternatives=['Article title','Cited title'].map(value=>({value,segments:['p3_s0']}))
const disagreementPage=()=>({...reviewPage(),total:1,values:[{...reviewValue('title',''),selectionId:disagreementSelection,modelValue:null,
  disagreement:[{path:[],alternatives:disagreementAlternatives}],correctionCompatibility:'compatible'}],reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0}} as DurablePage)
it('shows both unselected readings, offers no Approve, ignores A, and saves the chosen reading',async()=> {
  const page=disagreementPage()
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/To check title Article title or Cited title/}))
  expect(screen.getByText('Different readings',{exact:true})).toBeVisible()
  expect(screen.getAllByText('read in p. 3 · not checked')).toHaveLength(2)
  expect(screen.queryByRole('button',{name:'Approve'})).toBeNull()
  expect(screen.getByRole('button',{name:'Edit'})).toBeVisible()
  expect(screen.getByRole('button',{name:'Reject'})).toBeVisible()
  expect(screen.getByRole('button',{name:'Use Article title'})).toHaveAttribute('aria-pressed','false')
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  fireEvent.keyDown(screen.getByRole('heading',{name:'Article title or Cited title'}),{key:'a'})
  expect(durableRequest).not.toHaveBeenCalledWith(expect.stringContaining('/values/'),expect.anything())
  fireEvent.click(screen.getByRole('button',{name:'Use Article title'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/title',expect.objectContaining({action:'APPROVED',choices:[{path:[],value:'Article title'}]})))
})
it('waits for a pick at every nested part and keeps the selected buttons visible',async()=> {
  const page=disagreementPage()
  page.values[0]={...page.values[0],node:{id:'work',name:'work',type:'object',children:[{id:'t',name:'title',type:'string'},{id:'y',name:'year',type:'integer'}]},
    modelValue:{title:null,year:null},disagreement:[{path:['t'],alternatives:disagreementAlternatives},{path:['y'],alternatives:disagreementAlternatives.map((a,i)=>({...a,value:1827+i}))}]}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/To check work/}))
  fireEvent.click(screen.getByRole('button',{name:'Use Cited title'}))
  expect(screen.getByRole('button',{name:'Use Cited title'})).toHaveAttribute('aria-pressed','true')
  expect(durableRequest).not.toHaveBeenCalledWith(expect.stringContaining('/values/'),expect.anything())
  fireEvent.click(screen.getByRole('button',{name:'Use 1827'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/title',expect.objectContaining({action:'APPROVED',choices:[{path:['t'],value:'Cited title'},{path:['y'],value:1827}]})))
})
it('changes a chosen reading only through Undo, which returns the value to To check',async()=> {
  const page=disagreementPage()
  page.values[0]={...page.values[0],correction:{revision:1,decision:{action:'APPROVED',value:'Article title',choices:[{path:[],value:'Article title'}],evidence:[],included:false}}}
  page.reviewCounts={required:1,toCheck:0,approved:1,edited:0,rejected:0}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  vi.mocked(durableRequest).mockImplementation((async(path:string)=>path.endsWith('/history')?{corrections:[]}:{id:'undo',revision:2,feedbackVersion:2,included:false}) as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/Approved title Article title/}))
  expect(screen.queryByRole('button',{name:'Use Cited title'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Undo'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/title',expect.objectContaining({action:'PENDING',expectedRevision:1})))
})

/** `skelet = {art, dele: [{nr, note}]}`, its art and its first note linked. */
const skeletArt={evidenceAnchorId:'a_p1_s0',resultPath:['records',0,'skelet','art'],precision:'segment'}
const skeletNote={evidenceAnchorId:'a_p1_s2_r1_c1',resultPath:['records',0,'skelet','dele',0,'note'],precision:'cell'}
const skeletPage=(correction:unknown=null,links:unknown[]=[skeletArt,skeletNote],snapshotVersion=1)=> {
  const node={id:'skelet',name:'skelet',type:'object',children:[{id:'art',name:'art',type:'string'},
    {id:'dele',name:'dele',type:'array',children:[{id:'nr',name:'nr',type:'string'},{id:'note',name:'note',type:'string'}]}]}
  const value={id:'v1',recordId:'document',fieldId:'skelet',path:['records',0,'skelet'],selectionId:'original',schemaRevisionId:'schema',node,
    modelValue:{art:'Human',dele:[{nr:'1',note:'Tooth'}]},evidence:[],links,grounding:'grounded',processing:'saved',lineage:[],correction,historicalCorrection:null}
  return {extractionId:'extraction',snapshotVersion,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
}
const openSkelet=async(correction:unknown=null,links:unknown[]=[skeletArt,skeletNote],readOnly=false,drafts?:CellDrafts)=> {
  const page=skeletPage(correction,links)
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'original',ordinal:1},pendingSelection:null,counts:{saved:1,inFlight:0}},page} as never)
  const onEvidence=vi.fn(),selection=createSelectionChannel()
  selection.select('v1',true,'extraction')
  const view=render(<Results attempt={article} document={null} currentSchema={null} selection={selection} onEvidence={onEvidence} readOnly={readOnly} drafts={drafts}/>)
  await screen.findByRole('region',{name:'Review skelet'})
  return {onEvidence,marks:()=>selection.snapshot().marks!,selection,page,view}
}

it('picks a part of a composite value: its mark, its Evidence, and its own editor when picked again',async()=>{
  const {onEvidence,marks,selection}=await openSkelet()
  expect(onEvidence).toHaveBeenLastCalledWith('a_p1_s0',undefined,skeletArt)
  // Each linked part is its own mark; the open value outlines them all.
  const tooth=marks().savedLinks!.find(saved=>saved.link===skeletNote)!.key
  expect(marks().describe.get(tooth)).toMatchObject({name:'skelet › dele › #1 › note',value:'Tooth'})
  expect(marks().selected).toBe('v1')
  const note=()=>screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'})
  fireEvent.click(note())
  expect(onEvidence).toHaveBeenLastCalledWith('a_p1_s2_r1_c1',undefined,skeletNote)
  expect(note()).toHaveAttribute('aria-pressed','true')
  expect(marks().selected).toBe(tooth)
  // A part with no link shows none; picking the chosen cell again edits it, and it stays the chosen one.
  expect(screen.getByRole('button',{name:'skelet › dele › #1 › nr: 1, to check'})).toHaveAttribute('title','Source not found')
  fireEvent.click(note())
  const editor=screen.getByRole('textbox',{name:'Reviewed value'})
  expect(editor).toHaveValue('Tooth')
  expect(marks().selected).toBe(tooth)
  fireEvent.keyDown(editor,{key:'Escape'})
  expect(screen.queryByRole('textbox',{name:'Reviewed value'})).toBeNull()
  expect(note()).toHaveAttribute('aria-pressed','true')
  // A part's mark selects its value and that part.
  act(()=>{selection.select(tooth,false,'extraction')})
  await waitFor(()=>expect(note()).toHaveAttribute('aria-pressed','true'))
  expect(marks().selected).toBe(tooth)
})

it('reveals each linked cell in a long Sections value when its Evidence is clicked',async()=>{
  const path=['records',0,'sections']
  const links=[0,1].map(index=>({evidenceAnchorId:'a_p1_s0',resultPath:[...path,index,'title'],precision:'segment'}))
  const page=skeletPage(null,links)
  const value=page.values[0]!
  Object.assign(value,{fieldId:'sections',path,node:{id:'sections',name:'sections',type:'array',children:[
    {id:'title',name:'title',type:'string'},
  ]},modelValue:[{title:'Earlier section'},{title:'Later section'}]})
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  const selection=createSelectionChannel(),onEvidence=vi.fn()
  render(<Results attempt={article} document={null} currentSchema={null} selection={selection} onEvidence={onEvidence}/>)
  const row=await screen.findByRole('button',{name:/^To check Sections/i})
  const pane=row.closest<HTMLElement>('.overflow-y-auto')!
  const scrollTo=pane.scrollTo=vi.fn()
  const geometry=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
    if(this===pane)return new DOMRect(0,0,350,100)
    if(this.getAttribute('aria-label')?.includes('Earlier section'))return new DOMRect(0,320,350,20)
    if(this.getAttribute('aria-label')?.includes('Later section'))return new DOMRect(0,900,350,20)
    return new DOMRect(0,0,350,1000)
  })
  try {
    const saved=selection.snapshot().marks!.savedLinks
    for(const [index,title,top] of [[0,'Earlier section',280],[1,'Later section',860]] as const) {
      const key=saved.find(item=>item.link===links[index])!.key
      act(()=>{selection.select(key,false,'extraction')})
      const cell=within(screen.getByRole('table',{name:'sections'})).getByRole('button',{name:new RegExp(title)})
      expect(cell).toHaveAttribute('aria-pressed','true')
      expect(scrollTo).toHaveBeenLastCalledWith({top,left:0,behavior:'auto'})
      expect(cell).toHaveFocus()
    }
    expect(scrollTo).toHaveBeenCalledTimes(2)
    expect(onEvidence).not.toHaveBeenCalled()
  } finally {geometry.mockRestore()}
})

it('shows approval only for the saved cell at its named snapshot',async()=>{
  const {page}=await openSkelet()
  const path=['records',0,'skelet','dele',0,'note']
  cellSaves(page)
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  fireEvent.click(within(screen.getByRole('group',{name:'Decision for skelet › dele › #1 › note'})).getByRole('button',{name:'Approve'}))
  expect(await screen.findByRole('button',{name:'skelet › dele › #1 › note: Tooth, approved'})).toHaveAttribute('aria-pressed','true')
  expect(screen.getByRole('button',{name:'skelet › dele › #1 › nr: 1, to check'})).toBeEnabled()
  expect(vi.mocked(durableRequest)).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/v1/cells',
    {snapshotVersion:1,expectedRevision:0,path,approved:true})
  expect(durableRequest).toHaveBeenCalledOnce()
  expect(readDurable).toHaveBeenCalledOnce()
  expect(readValues).not.toHaveBeenCalled()
})

it('edits one cell from its own decision: the save names the cell and its value, and the other cells stay to check',async()=>{
  const {page}=await openSkelet()
  const path=['records',0,'skelet','dele',0,'note']
  cellSaves(page)
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  const decision=()=>within(screen.getByRole('group',{name:'Decision for skelet › dele › #1 › note'}))
  fireEvent.click(decision().getByRole('button',{name:'Edit'}))
  fireEvent.change(decision().getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Molar'}})
  fireEvent.click(decision().getByRole('button',{name:'Save'}))
  expect(await screen.findByRole('button',{name:'skelet › dele › #1 › note: Molar, edited'})).toHaveAttribute('aria-pressed','true')
  expect(vi.mocked(durableRequest)).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/v1/cells',
    {snapshotVersion:1,expectedRevision:0,path,value:'Molar'})
  expect(decision().getByRole('button',{name:'Undo edit'})).toBeEnabled()
  expect(screen.getByRole('button',{name:'skelet › dele › #1 › nr: 1, to check'})).toBeEnabled()
})

it('one-by-one advances to the next unread cell only once the current approval is saved',async()=>{
  const {page}=await openSkelet(null,[skeletArt,{...skeletNote,verbatim:false}])
  const writing=Promise.withResolvers<void>()
  cellSaves(page,writing.promise)
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  const selectedCell=()=>screen.getByRole('button',{name:'skelet › dele › #1 › nr: 1, to check'})
  expect(selectedCell()).toHaveAttribute('aria-pressed','true')
  fireEvent.keyDown(selectedCell(),{key:'a'})
  await screen.findByText('Saving your decision…')
  expect(selectedCell()).toHaveAttribute('aria-pressed','true')
  writing.resolve()
  await waitFor(()=>expect(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth, to check'})).toHaveAttribute('aria-pressed','true'))
})

const nrCell='skelet › dele › #1 › nr',noteCell='skelet › dele › #1 › note'
const cellPath=(column:string)=>['records',0,'skelet','dele',0,column]

it.each([false, true])('uses the selected cell’s approval for its explanation and the owner’s for whole-value actions (cell approved: %s)', async cellApproved => {
  const ownerDecision = cellApproved ? null : {revision: 1, decision: {action: 'APPROVED', included: false, evidence: []}}
  const page = skeletPage(ownerDecision, [skeletArt, {...skeletNote, verbatim: true}])
  const path = cellPath('note')
  const value = {...page.values[0], approvedCells: cellApproved ? [path] : [], check: {protocol: 2, judgments: [
    {technique: 'token', path, status: 'ok', label: 0}, {technique: 'embedding', path, status: 'ok', label: 0},
  ]}}
  vi.mocked(readDurable).mockResolvedValue({state: pausedState, page: {...page, values: [value]}} as never)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={() => {}} />)
  fireEvent.click(await screen.findByRole('button', {name: 'Review one by one'}))
  const card = within(screen.getByRole('region', {name: 'Review skelet'}))
  const cell = card.getByRole('button', {name: new RegExp('^' + noteCell + ': Tooth')})
  if (cell.getAttribute('aria-pressed') !== 'true') fireEvent.click(cell)
  expect(card.getByRole('heading', {name: 'Tooth'})).toBeVisible()
  if (cellApproved) {
    expect(card.queryByText('Uncertain model reading.')).toBeNull()
    expect(card.queryByText('Unusual value for this field.')).toBeNull()
    expect(card.getByText('Approved')).toBeVisible()
    expect(card.getByRole('button', {name: /Approve value and next/})).toBeEnabled()
    expect(card.getByRole('button', {name: /^Edit/})).toBeEnabled()
    expect(card.getByRole('button', {name: /^Reject/})).toBeEnabled()
  } else {
    expect(card.getByText('Uncertain model reading.')).toBeVisible()
    expect(card.getByText('Unusual value for this field.')).toBeVisible()
    expect(card.queryByText('Approved')).toBeNull()
    expect(card.getByText('Value approved')).toBeVisible()
    expect(card.getByText('No individual approval recorded')).toBeVisible()
    expect(card.getByRole('button', {name: 'Undo'})).toBeEnabled()
    expect(card.queryByRole('button', {name: /Approve value and next/})).toBeNull()
  }
})

function cellReceipt(cells: DurableCellReceipt['cells'], overrides: Partial<DurableCellReceipt> = {}): DurableCellReceipt {
  return {id:'00000000-0000-4000-8000-000000000001',extractionId:'extraction',valueId:'v1',snapshotVersion:1,baseFeedbackVersion:0,feedbackVersion:1,
    baseRevision:0,revision:1,included:false,review:null,action:'PENDING',cells,
    tableCounts:{eligible:2,approved:cells.filter(cell=>cell.state==='approved').length,edited:cells.filter(cell=>cell.state==='edited').length},...overrides}
}

const cellSaves=(page:DurablePage,gate?:Promise<unknown>)=> {
  type CellWrite = {path?: (string|number)[]; paths?: (string|number)[][]; value?: string; approved?: boolean; expectedRevision:number}
  const saves:CellWrite[]=[]
  vi.mocked(durableRequest).mockImplementation((async(url:string,body:CellWrite)=> {
    if(!url.endsWith('/cells') || !body) throw new Error('Unexpected follow-up read: '+url)
    saves.push(body)
    const cells = (body.paths ?? [body.path!]).map(path=>body.value===undefined
      ? {path,state:body.approved?'approved' as const:'pending' as const}
      : {path,state:'edited' as const,value:body.value})
    const version=page.feedbackVersion+saves.length
    const receipt=cellReceipt(cells,{valueId:page.values[0]!.id,snapshotVersion:page.snapshotVersion,baseRevision:body.expectedRevision,
      revision:body.expectedRevision+1,baseFeedbackVersion:version-1,feedbackVersion:version,
      tableCounts:{eligible:2,approved:saves.filter(write=>write.approved).reduce((n,write)=>n+(write.paths?.length??1),0),
        edited:saves.filter(write=>write.value!==undefined).length}})
    await gate
    return receipt
  }) as never)
  return saves
}
const approveCell=(name:string)=>fireEvent.click(within(screen.getByRole('group',{name:`Decision for ${name}`})).getByRole('button',{name:/^Approve/}))

it('keeps a saved cell approved, with its revision, in the list and a reopened review while the reads still answer without it',async()=>{
  // The reader keeps answering with the page read before the save.
  const {page}=await openSkelet(),saves=cellSaves(page)
  expect(within(screen.getByRole('region',{name:'Check first'})).getByRole('button',{name:/nr/})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:`${nrCell}: 1, to check`}))
  approveCell(nrCell)
  await screen.findByRole('button',{name:`${nrCell}: 1, approved`})
  await act(async()=>{})
  fireEvent.click(screen.getByRole('button',{name:/^To check skelet (?!›)/,expanded:true}))
  expect(screen.queryByRole('region',{name:'Review skelet'})).toBeNull()
  expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/^To check skelet (?!›)/}))
  expect(screen.getByRole('button',{name:`${nrCell}: 1, approved`})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:`${noteCell}: Tooth`}))
  approveCell(noteCell)
  await screen.findByRole('button',{name:`${noteCell}: Tooth, approved`})
  expect(saves).toEqual([{snapshotVersion:1,expectedRevision:0,path:cellPath('nr'),approved:true},
    {snapshotVersion:1,expectedRevision:1,path:cellPath('note'),approved:true}])
})

it('shows a cell approval in its review although another of its cells was chosen on the source while it saved',async()=>{
  const {page,selection,marks}=await openSkelet(),gate=Promise.withResolvers<void>(),saves=cellSaves(page,gate.promise)
  fireEvent.click(screen.getByRole('button',{name:`${nrCell}: 1, to check`}))
  approveCell(nrCell)
  await waitFor(()=>expect(saves).toHaveLength(1))
  act(()=>{selection.select(marks().savedLinks!.find(saved=>saved.link===skeletNote)!.key,false,'extraction')})
  await act(async()=>gate.resolve())
  expect(await screen.findByRole('button',{name:`${nrCell}: 1, approved`})).toBeVisible()
  approveCell(noteCell)
  await screen.findByRole('button',{name:`${noteCell}: Tooth, approved`})
  expect(saves[1]).toMatchObject({expectedRevision:1,path:cellPath('note')})
})

it('approves every open cell of a value in one save',async()=>{
  const {page}=await openSkelet(),saves=cellSaves(page)
  fireEvent.click(screen.getByRole('button',{name:'Approve all 2 cells'}))
  await screen.findByRole('button',{name:`${noteCell}: Tooth, approved`})
  expect(screen.getByRole('button',{name:`${nrCell}: 1, approved`})).toBeVisible()
  expect(saves).toEqual([{snapshotVersion:1,expectedRevision:0,paths:[cellPath('nr'),cellPath('note')],approved:true}])
  expect(screen.queryByRole('button',{name:/^Approve (all|remaining)/})).toBeNull()
})

it('labels top-level values and nested parts consistently across the header and one-by-one review, and places shortcut A on the cell button',async()=>{
  const base=skeletPage(null,[skeletArt,skeletNote])
  const extra=reviewValue('b','Second title') as unknown as DurablePage['values'][number]
  const page={...base,values:[...base.values,extra],total:2,reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,status:'COMPLETED'},page} as never)
  const path=['records',0,'skelet','dele',0,'nr']
  cellSaves(page)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  expect(await screen.findByText('of 2 values checked')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByText('Check first').parentElement).toHaveTextContent('Check first · 2 values left (4 parts)')

  // On a reviewable cell of a mixed composite, shortcut A sits on the cell's Approve and next button, not whole-value Approve value and next.
  const cellGroup=screen.getByRole('group',{name:`Decision for ${nrCell}`})
  expect(within(cellGroup).getByRole('button',{name:/^Approve and next/})).toHaveTextContent('Approve and next A')
  const wholeApprove=screen.getByRole('button',{name:/^Approve value and next/})
  expect(wholeApprove.querySelector('kbd')).toBeNull()
  expect(wholeApprove).toHaveTextContent(/^Approve value and next$/)

  fireEvent.click(within(cellGroup).getByRole('button',{name:/^Approve and next/}))
  await waitFor(()=>expect(screen.getByText('Check first').parentElement).toHaveTextContent('Check first · 2 values left (3 parts)'))
  expect(screen.getByText('of 2 values checked')).toBeVisible()

  // Whole-value approvals leave unapproved cells clearly labelled as cells left.
  const approvedAllPage={...page,feedbackVersion:2,reviewCounts:{required:2,toCheck:0,approved:2,edited:0,rejected:0},
    values:[{...page.values[0],approvedCells:[path],correction:{revision:2,feedbackVersion:2,decision:{action:'APPROVED'}}},{...extra,correction:{revision:1,feedbackVersion:2,decision:{action:'APPROVED'}}}]} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,status:'COMPLETED',feedbackVersion:2},page:approvedAllPage} as never)
  fireEvent.focus(window)
  expect(await screen.findByText('of 2 values checked')).toBeVisible()
  expect(await screen.findByText('The rest, in the document · 1 cell left')).toBeVisible()
})

it.each([['the list',false],['one-by-one review',true]] as const)('keeps the saved review that opened while a cell approval was being saved in %s',async(_view,oneByOne)=>{
  const live=skeletPage(null,undefined,2),gate=Promise.withResolvers<void>(),historicalRead=Promise.withResolvers<DurablePage>()
  live.values.push(reviewValue('b','Second title') as never)
  const historical={...live,snapshotVersion:1,finalization:{id:'final',snapshotVersion:1,feedbackVersion:0}}
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page:live} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[],
    finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:0}]} as never)
  // The saved review's read is pending; it is the only read of a cut: a saved review is not read again for the save.
  vi.mocked(readValues).mockReturnValueOnce(historicalRead.promise).mockResolvedValue({...live,feedbackVersion:1})
  const saves=cellSaves(live,gate.promise)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Open finalized review of results 1'}))
  if(oneByOne)fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  else {
    fireEvent.click(await screen.findByRole('button',{name:/^To check skelet (?!›)/}))
    fireEvent.click(screen.getByRole('button',{name:`${nrCell}: 1, to check`}))
  }
  approveCell(nrCell)
  await waitFor(()=>expect(saves).toHaveLength(1))
  await act(async()=>historicalRead.resolve(historical as DurablePage))
  await screen.findByText(/Showing saved results 1 · reviewed/)
  await act(async()=>gate.resolve())
  await act(async()=>{})
  expect(readValues).toHaveBeenCalledOnce()
  expect(screen.getByText(/Showing saved results 1 · reviewed/)).toBeVisible()
  expect(screen.queryByRole('heading',{name:'Second title'})).toBeNull()
})

it('lets a part be picked in a saved review',async()=>{
  const {marks}=await openSkelet(null,undefined,true)
  const note=screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'})
  expect(note).toBeEnabled()
  fireEvent.click(note)
  expect(marks().selected).toBe(marks().savedLinks!.find(saved=>saved.link===skeletNote)!.key)
})

it('lets a part be picked while a decision saves; the decisions and moves wait',async()=>{
  const {marks}=await openSkelet()
  vi.mocked(durableRequest).mockReturnValue(new Promise(()=>{}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:'Approve value and next'}))
  await screen.findByText('Saving your decision…')
  const note=screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'})
  expect(note).toBeEnabled()
  fireEvent.click(note)
  expect(note).toHaveAttribute('aria-pressed','true')
  expect(marks().selected).toBe(marks().savedLinks!.find(saved=>saved.link===skeletNote)!.key)
  expect(screen.getByRole('button',{name:'Approve value and next'})).toBeDisabled()
  expect(screen.getByRole('button',{name:/Previous/})).toBeDisabled()
  // Up next goes straight to a value, as the record's strip did: it waits too.
  const upNext=within(screen.getByText('Up next').parentElement!).getAllByRole('button')
  expect(upNext.length).toBeGreaterThan(0)
  for(const each of upNext)expect(each).toBeDisabled()
})

it('styles each part\'s mark by its own link, not by the whole value\'s',async()=>{
  const ruleArt={...skeletArt,linkedBy:'lexical'},doubtfulNote={...skeletNote,verbatim:false}
  const {marks}=await openSkelet(null,[ruleArt,doubtfulNote])
  const key=(link:unknown)=>marks().savedLinks!.find(saved=>saved.link===link)!.key
  expect(marks().describe.get('v1')!.style).toBe('rule')
  expect(marks().describe.get(key(ruleArt))!.style).toBe('rule')
  expect(marks().describe.get(key(doubtfulNote))!.style).toBe('doubtful')
})

it('keys a value\'s correction Evidence as its own mark, named by the value and lit with it',async()=>{
  const {marks}=await openSkelet({revision:1,decision:{action:'EDITED',value:{art:'Human',dele:[]},included:true,evidence:[{anchorId:'a_p1_s1',occurrenceIds:['o1']}]}})
  const own=marks().savedLinks!.find(saved=>saved.occurrenceIds)!
  expect(own.key).toBe('v1#correction')
  expect(own.link.evidenceAnchorId).toBe('a_p1_s1')
  expect(marks().describe.get(own.key)).toMatchObject({name:'skelet'})
  expect(marks().describe.get('v1')).toMatchObject({name:'skelet (extracted)',
    value:JSON.stringify({art:'Human',dele:[{nr:'1',note:'Tooth'}]}),word:null})
  expect(ownsMark(marks().selected!,own.key)).toBe(true)
})

it('offers an edited value\'s parts to pick, linked only where the model read the same; its correction Evidence lights with a part',async()=>{
  const {onEvidence,marks}=await openSkelet({revision:1,decision:{action:'EDITED',value:{art:'Animal',dele:[{nr:'1',note:'Tooth'}]},included:true,
    evidence:[{anchorId:skeletNote.evidenceAnchorId,occurrenceIds:['o1']}]}})
  expect(onEvidence).toHaveBeenLastCalledWith(skeletNote.evidenceAnchorId,['o1'])
  // The edited art has no link; its model link stays the whole value's mark.
  expect(screen.getByRole('button',{name:'skelet › art: Animal'})).toHaveAttribute('title','Source not found')
  expect(marks().savedLinks!.find(saved=>saved.link===skeletArt)!.key).toBe('v1')
  const tooth=marks().savedLinks!.find(saved=>saved.link===skeletNote)!.key
  expect(tooth).not.toBe('v1')
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  expect(onEvidence).toHaveBeenLastCalledWith('a_p1_s2_r1_c1',undefined,skeletNote)
  expect(marks().selected).toBe(tooth)
  expect(ownsMark(tooth,'v1#correction')&&marks().savedLinks!.some(saved=>saved.key==='v1#correction')).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  expect(onEvidence).toHaveBeenLastCalledWith(skeletNote.evidenceAnchorId,['o1'])
})

/** a and b link to their own anchors; c has only its correction's Evidence. */
const linkedPage=()=>{
  const page=reviewPage(),link=(id:string)=>[{evidenceAnchorId:`${id}-anchor`,resultPath:['records',0,id],precision:'segment'}]
  page.values=[{...page.values[0]!,links:link('a')},{...page.values[1]!,links:link('b')},
    {...page.values[2]!,correction:{revision:1,decision:{action:'EDITED',value:'Corrected',included:true,evidence:[{anchorId:'own-anchor',occurrenceIds:['o1']}]}}}] as never
  return page
}
const article={extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt

it('takes a value link once its values are read, never again across a re-key, and leaves another Extraction\'s',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:reviewPage()} as never)
  const selection=createSelectionChannel()
  selection.select('b',true,'extraction')
  const view=render(<Results key="live" attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  expect(await screen.findByRole('region',{name:'Review b'})).toBeVisible()
  expect(selection.snapshot().request).toBeNull()
  // Another cut of the same Extraction opens nothing: the link was taken.
  view.rerender(<Results key="cut" attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  await screen.findByRole('button',{name:'Review one by one'})
  expect(screen.queryByRole('region',{name:'Review b'})).toBeNull()
  act(()=>{selection.select('a',true,'other')})
  expect(screen.queryByRole('region',{name:'Review a'})).toBeNull()
  expect(selection.snapshot().request).toMatchObject({key:'a',extractionId:'other'})
})

it('keeps the open review and its draft when a value link names the value already open',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:reviewPage()} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button',{name:/To check b Second title/}))
  fireEvent.click(screen.getByRole('button',{name:/^Edit/}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Unsaved draft'}})
  act(()=>{selection.select('b',true,'extraction')})
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Unsaved draft')
  expect(selection.snapshot().request).toBeNull()
})

it('scrolls once per value link in one-by-one: the follow for another linked value, choose for the same one or a correction\'s Evidence',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:linkedPage()} as never)
  const onEvidence=vi.fn(),selection=createSelectionChannel()
  render(<Results attempt={article} document={decodeParsedDocument(rawDocument)} currentSchema={null} onEvidence={onEvidence} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith('a-anchor',undefined,expect.objectContaining({precision:'segment'}))
  onEvidence.mockClear()
  act(()=>{selection.select('b',true,'extraction')})
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith('b-anchor',undefined,expect.objectContaining({precision:'segment'}))
  // Nothing the follow follows changes, so choose scrolls.
  act(()=>{selection.select('b',true,'extraction')})
  expect(onEvidence).toHaveBeenCalledTimes(2)
  expect(onEvidence).toHaveBeenLastCalledWith('b-anchor',undefined,expect.objectContaining({precision:'segment'}))
  act(()=>{selection.select('c',true,'extraction')})
  expect(onEvidence).toHaveBeenCalledTimes(3)
  expect(onEvidence).toHaveBeenLastCalledWith('own-anchor',['o1'])
})

it('scrolls a value link in one-by-one once, when the pinned source it waits for arrives',async()=>{
  const document=decodeParsedDocument(rawDocument)
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,sourceRevisionId:'pinned'},page:linkedPage()} as never)
  const source=Promise.withResolvers<unknown>()
  vi.mocked(durableRequest).mockReturnValue(source.promise as never)
  const onEvidence=vi.fn(),selection=createSelectionChannel()
  render(<Results attempt={article} document={document} documentRevisionId="newer" currentSchema={null} onEvidence={onEvidence} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  act(()=>{selection.select('b',true,'extraction')})
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(onEvidence).not.toHaveBeenCalled()
  await act(async()=>source.resolve({sourceRevisionId:'pinned',document,markdown:'# Saved source'}))
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith('b-anchor',undefined,expect.objectContaining({precision:'segment'}))
})

it('reads a value its page lacks on its own, and one-by-one follows it once it arrives',async()=>{
  const page=linkedPage()
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  const lookup=Promise.withResolvers<unknown>()
  vi.mocked(durableRequest).mockReturnValue(lookup.promise as never)
  const onEvidence=vi.fn(),selection=createSelectionChannel()
  render(<Results attempt={article} document={decodeParsedDocument(rawDocument)} currentSchema={null} onEvidence={onEvidence} selection={selection}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  onEvidence.mockClear()
  act(()=>{selection.select('z',true,'extraction')})
  expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/z?snapshotVersion=1&feedbackVersion=0')
  expect(onEvidence).not.toHaveBeenCalled()
  const z={...reviewValue('z','Off-page title'),links:[{evidenceAnchorId:'z-anchor',resultPath:['records',0,'z'],precision:'segment'}]}
  await act(async()=>lookup.resolve({...page,values:[z]}))
  expect(screen.getByRole('heading',{name:'Off-page title'})).toBeVisible()
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith('z-anchor',undefined,expect.objectContaining({precision:'segment'}))
  // The same link again: the open review holds the value, so choose scrolls to it once.
  act(()=>{selection.select('z',true,'extraction')})
  await act(async()=>{})
  expect(onEvidence).toHaveBeenCalledTimes(2)
  expect(onEvidence).toHaveBeenLastCalledWith('z-anchor',undefined,expect.objectContaining({precision:'segment'}))
})

it('holds a value link that arrives while the rail is collapsed, and scrolls to it once on expand',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:linkedPage()} as never)
  const onEvidence=vi.fn(),selection=createSelectionChannel()
  const props={attempt:article,document:decodeParsedDocument(rawDocument),currentSchema:null,onEvidence,selection}
  const view=render(<Results {...props}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  onEvidence.mockClear()
  view.rerender(<Results {...props} railOpen={false}/>)
  act(()=>{selection.select('b',true,'extraction')})
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  expect(selection.snapshot().request).toMatchObject({key:'b'})
  view.rerender(<Results {...props}/>)
  // One scroll, to the value asked for: none back to the one shown before.
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(onEvidence).toHaveBeenCalledExactlyOnceWith('b-anchor',undefined,expect.objectContaining({precision:'segment'}))
  // In the list, expanding chooses the value, as a click does.
  fireEvent.click(screen.getByRole('button',{name:'Leave one-by-one review, back to the list'}))
  view.rerender(<Results {...props} railOpen={false}/>)
  act(()=>{selection.select('a',true,'extraction')})
  expect(onEvidence).toHaveBeenCalledOnce()
  view.rerender(<Results {...props}/>)
  expect(onEvidence).toHaveBeenCalledTimes(2)
  expect(onEvidence).toHaveBeenLastCalledWith('a-anchor',undefined,expect.objectContaining({precision:'segment'}))
})

it.each(['on','off'] as const)('takes a pending value link %s its page once under StrictMode when the values are already read',async(where)=>{
  const page=linkedPage()
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  const z={...reviewValue('z','Off-page title'),links:[{evidenceAnchorId:'z-anchor',resultPath:['records',0,'z'],precision:'segment'}]}
  vi.mocked(durableRequest).mockResolvedValue({...page,values:[z]})
  const reader=createDurableReader(article),selection=createSelectionChannel(),onEvidence=vi.fn()
  // A reader that already holds the values, as when Results mounts again for another cut of its Extraction.
  const release=reader.wantPages()
  await waitFor(()=>expect(reader.snapshot().latestPage).not.toBeNull())
  selection.select(where==='on'?'b':'z',true,'extraction')
  render(<StrictMode><DurableResults reader={reader} drafts={createCellDrafts()} attempt={article} document={null} currentSchema={null} onEvidence={onEvidence} selection={selection}/></StrictMode>)
  expect(await screen.findByRole('region',{name:where==='on'?'Review b':'Review z'})).toBeVisible()
  if(where==='on')expect(onEvidence).toHaveBeenCalledExactlyOnceWith('b-anchor',undefined,expect.objectContaining({precision:'segment'}))
  else expect(durableRequest).toHaveBeenCalledOnce()
  release();reader.dispose()
})

it('publishes its marks with its Extraction, and clears them and the dim when it goes',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:linkedPage()} as never)
  const selection=createSelectionChannel()
  const view=render(<Results attempt={article} document={decodeParsedDocument(rawDocument)} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)
  await waitFor(()=>expect(selection.snapshot().marks?.extractionId).toBe('extraction'))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(selection.snapshot().dim).toMatchObject({evidenceAnchorId:'a-anchor'})
  view.unmount()
  expect(selection.snapshot()).toMatchObject({marks:null,dim:null})
})

it('does not reopen locally approved values while the page refresh is pending',async()=>{
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page:reviewPage()} as never).mockReturnValue(new Promise(()=>{}))
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  for(let index=0;index<3;index++){
    fireEvent.click(await screen.findByRole('button',{name:/Approve and next/}))
    await waitFor(()=>expect(durableRequest).toHaveBeenCalledTimes(index+1))
    await act(async()=>{})
  }
  expect(screen.queryByRole('button',{name:/Approve and next/})).toBeNull()
  expect(screen.getByText(/All (saved values are )?checked/)).toBeVisible()
  expect(vi.mocked(durableRequest).mock.calls.map(call=>call[0])).toEqual([
    '/api/extractions/extraction/durable/values/a',
    '/api/extractions/extraction/durable/values/b',
    '/api/extractions/extraction/durable/values/c',
  ])
})

it('puts later ungrounded values and table cells before ordinary values and opens the selected cell Evidence',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const anchor=document.evidence_index.anchors[0]!.anchor_id
  const page=reviewPage()
  const first={...page.values[0]!,links:[{resultPath:['records',0,'a'],evidenceAnchorId:anchor,verbatim:true}]}
  const unlinked={...page.values[1]!,recordId:'second',path:['records',1,'b']}
  const cellPath=['records',2,'measurements',1,'week12']
  const cellLink={resultPath:cellPath,evidenceAnchorId:anchor,verbatim:false,precision:'cell' as const}
  const table={...page.values[2]!,recordId:'third',path:['records',2,'measurements'],
    node:{id:'measurements',name:'measurements',type:'array' as const,children:[{id:'week12',name:'week12',type:'number' as const}]},
    modelValue:[{week12:21},{week12:22}],links:[
      {...cellLink,resultPath:['records',2,'measurements',0,'week12'],verbatim:true},
      cellLink,
    ]}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,values:[first,unlinked,table]}} as never)
  const onEvidence=vi.fn()
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={document}
    currentSchema={null} onEvidence={onEvidence} selection={selection}/>)

  const checkFirst=await screen.findByRole('region',{name:'Check first'})
  const priorityRows=within(checkFirst).getAllByRole('button')
  expect(priorityRows).toHaveLength(2)
  expect(priorityRows[0]).toHaveAccessibleName(/Second title.*Source not found/)
  expect(priorityRows[1]).toHaveAccessibleName(/measurements › #2 › week12.*22.*Not an exact match/)
  expect(checkFirst).toHaveTextContent('Record 2')
  expect(checkFirst).toHaveTextContent('Record 3')
  expect(checkFirst.compareDocumentPosition(screen.getByText('First title'))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(priorityRows[1]!)
  expect(onEvidence).toHaveBeenCalledWith(anchor,undefined,cellLink)
  expect(selection.snapshot().marks?.selected).toBe('c#'+JSON.stringify(cellPath))
  expect(screen.getByRole('table',{name:'measurements'})).toBeVisible()

  fireEvent.click(screen.getByRole('button',{name:'Show in their place'}))
  expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/To check measurements/}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))
  fireEvent.click(screen.getByRole('button',{name:/^To check a First title/}))
  fireEvent.click(screen.getByRole('button',{name:'Show them first'}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/^Skip/}))
  expect(screen.getByRole('heading',{name:'22'})).toBeVisible()
  expect(onEvidence).toHaveBeenLastCalledWith(anchor,undefined,cellLink)
})

it('keeps the open value, its unsaved edit and every decision when the order is switched, and writes nothing',async()=>{
  const page=reviewPage()
  const approved={...page.values[0]!,correction:{id:'c',revision:1,decision:{action:'APPROVED',evidence:[],included:true}}} as DurablePage['values'][number]
  // The three records name the same field: the open value is told apart by its saved identity, never by its name.
  const field={fieldId:'a',node:{id:'a',name:'a',type:'string' as const}}
  const unlinked={...page.values[1]!,...field,recordId:'second',path:['records',1,'a']}
  const twin={...page.values[2]!,...field,recordId:'third',path:['records',2,'a'],
    links:[{resultPath:['records',2,'a'],evidenceAnchorId:'anchor',verbatim:true}]}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,values:[approved,unlinked,twin]}} as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(within(await screen.findByRole('region',{name:'Check first'})).getByRole('button',{name:/Second title/}))
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'My unsaved correction'}})
  for(const [action,section] of [['Show in their place',/^Record 2/],['Show them first','Check first']] as const) {
    fireEvent.click(screen.getByRole('button',{name:action}))
    const draft=screen.getByRole('textbox',{name:'Reviewed value'})
    expect(draft).toHaveValue('My unsaved correction')
    expect(draft.closest('[data-result-key]')).toHaveAttribute('data-result-key','b')
    expect(draft.closest('section[aria-label]:not([aria-label="Review a"])')).toHaveAccessibleName(section)
    // The other records keep their decisions and what is left to check, under their own headers.
    expect(screen.getByRole('region',{name:'Record 1, all checked'})).toBeVisible()
    expect(screen.getByRole('region',{name:'Record 3, 1 to check'})).toBeVisible()
  }
  expect(durableRequest).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/b',
    expect.objectContaining({action:'EDITED',value:'My unsaved correction',expectedRevision:0,snapshotVersion:1})))
  expect(durableRequest).toHaveBeenCalledTimes(1)
})

/** A linked value in its own record: printed as such (`verbatim`) or not, to check or approved as it was. */
const linked=(id:string,record:number,verbatim:boolean,approved=false)=>({...reviewValue(id,`Title ${id}`),recordId:`record-${record}`,path:['records',record,id],
  links:[{resultPath:['records',record,id],evidenceAnchorId:id,verbatim}],
  correction:approved?{id:`c-${id}`,revision:1,decision:{action:'APPROVED',evidence:[],included:true}}:null}) as unknown as DurablePage['values'][number]
/** Four values not printed as such (a to d, those in `approved` approved) and a plain one, e. */
const learningPage=(approved='',snapshotVersion=1)=>({...reviewPage(snapshotVersion,approved.length),total:5,
  reviewCounts:{required:5,toCheck:5-approved.length,approved:approved.length,edited:0,rejected:0},
  values:[...[...'abcd'].map((id,record)=>linked(id,record,false,approved.includes(id))),linked('e',4,true)]}) as DurablePage

it('learns from the approvals of this review: the rest of a kind returns to its place, the card moves on by it and says so once',async()=>{
  let saved=''
  vi.mocked(readDurable).mockImplementation((async()=>({state:pausedState,page:learningPage(saved)})) as never)
  vi.mocked(durableRequest).mockImplementation((async()=>({id:'correction',revision:1,feedbackVersion:saved.length,included:false})) as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  // The third approval settles the kind: the fourth is next in its place, not the plain one that came early after the third.
  for(const [id,next] of [['a','b'],['b','c'],['c','d']] as const) {
    saved+=id
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
    expect(await screen.findByRole('heading',{name:`Title ${next}`})).toBeVisible()
  }
  const said=()=>screen.queryByText(/You approved/)?.closest('[role="status"]')
  await waitFor(()=>expect(said()).toHaveTextContent('You approved 3 marked “Not an exact match” as they were. The other 1 is back in its place.'))
  // Its own reason stays on the value.
  expect(screen.getByText('Not an exact match.')).toBeVisible()
  // Said once: not on the next card, nor on a return to this one.
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Title e'})).toBeVisible()
  expect(said()).toBeUndefined()
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'Title d'})).toBeVisible()
  expect(said()).toBeUndefined()

  // The list keeps saying it, with the way to have them first again.
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))
  expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/^To check d Title d/}))
  fireEvent.click(within(said() as HTMLElement).getByRole('button',{name:'Show them first again'}))
  expect(said()).toBeUndefined()
  const first=screen.getByRole('region',{name:'Check first'})
  expect(within(first).getByRole('button',{name:/^To check d Title d.*Not an exact match, Record 4/})).toBeVisible()
  expect(within(first).getByRole('button',{name:/^To check e Title e.*From the rest of the document/})).toBeVisible()
  expect(screen.getByRole('button',{name:'Show in their place'}).parentElement).toHaveTextContent('1 to check first, plus 1 from the rest')
  expect(durableRequest).toHaveBeenCalledTimes(3)
})

it('learns nothing from approvals saved before this review',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:learningPage('abc')} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  expect(within(await screen.findByRole('region',{name:'Check first'})).getByRole('button',{name:/^To check d Title d.*Not an exact match, Record 4/})).toBeVisible()
  expect(screen.queryByText(/You approved/)).toBeNull()
})

it('keeps the learned order of the live page until an opened cut replaces it',async()=>{
  const historicalRead=Promise.withResolvers<DurablePage>()
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page:learningPage('',2)} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[],finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:0}]} as never)
  vi.mocked(readValues).mockReturnValue(historicalRead.promise)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  const leading=()=>within(screen.getByRole('region',{name:'Check first'})).getAllByRole('button').map(row=>row.getAttribute('aria-label')!.match(/Title \w/)![0])
  // The plain value comes early among the four to check first, and the strip counts both clearly.
  await waitFor(()=>expect(leading()).toEqual(['Title a','Title b','Title c','Title e','Title d']))
  expect(screen.getByRole('button',{name:'Show in their place'}).parentElement).toHaveTextContent('4 to check first, plus 1 from the rest')
  expect(within(screen.getByRole('region',{name:'Check first'})).getAllByRole('button')[3]).toHaveAccessibleName(/From the rest of the document/)
  fireEvent.click(await screen.findByRole('button',{name:'Open finalized review of results 1'}))
  expect(leading()).toEqual(['Title a','Title b','Title c','Title e','Title d'])
  // The saved cut shows its sequence as it was built.
  await act(async()=>historicalRead.resolve({...learningPage(),finalization:{id:'final',snapshotVersion:1,feedbackVersion:0}} as DurablePage))
  await screen.findByText(/Showing saved results 1/)
  expect(leading()).toEqual(['Title a','Title b','Title c','Title d'])
  expect(screen.getByRole('button',{name:'Show in their place'}).parentElement).toHaveTextContent('4 to check first, then the rest')
})

it.each(['a','c'])('starts with the strongest reason from %s and keeps open drafts on their card',async(start)=>{
  const page=reviewPage()
  // In the document, a value not printed as such comes before one with no source.
  const inexact={...page.values[0]!,links:[{resultPath:['records',0,'a'],evidenceAnchorId:'anchor',verbatim:false}]}
  const plain={...page.values[2]!,links:[{resultPath:['records',0,'c'],evidenceAnchorId:'anchor',verbatim:true}]}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,values:[inexact,page.values[1]!,plain]}} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(await screen.findByRole('button',{name:'Show in their place'}))
  fireEvent.click(screen.getByRole('button',{name:new RegExp('^To check '+start+' ')}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:start==='a'?'First title':'Third title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/^Edit/}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'My unsaved correction'}})
  expect(screen.getByRole('button',{name:'Start with the 2 to check first'})).toBeDisabled()
  const upcoming=within(screen.getByText('Up next').parentElement!).getByRole('button',{name:/Second title/})
  expect(upcoming).toBeDisabled()
  fireEvent.click(upcoming)
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('My unsaved correction')
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  fireEvent.click(screen.getByRole('button',{name:'Start with the 2 to check first'}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(durableRequest).not.toHaveBeenCalled()
})

it('keeps missing Evidence visible on a previously approved card',async()=>{
  const page=reviewPage()
  page.values[0]={...page.values[0]!,correction:linked('a',0,true,true).correction}
  page.values[1]=linked('b',0,true)
  page.values[2]=linked('c',0,true)
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  const card=within(screen.getByRole('region',{name:'Review a'}))
  expect(card.getByRole('heading',{name:'First title'})).toBeVisible()
  expect(card.getByText('Approved')).toBeVisible()
  expect(card.getByText('Source not found')).toBeVisible()
})

it('opens the first ordinary value in document order when all flags were approved before reopening',async()=>{
  const values=[...['a','b','c'].map((id,i)=>linked(id,i,false,true)),linked('d',3,true),linked('e',4,true)]
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...reviewPage(),values,total:5,reviewCounts:{required:5,toCheck:2,approved:3,edited:0,rejected:0}}} as never)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'Title d'})).toBeVisible()
})

it('keeps the final sample and its place after three no-source approvals while reads lag',async()=>{
  const values=[...['a','b','c'].map(id=>({...linked(id,0,true),links:[]})),...['d','e','f'].map(id=>linked(id,0,true))]
  const page={...reviewPage(),values,total:6,reviewCounts:{required:6,toCheck:6,approved:0,edited:0,rejected:0}}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  let feedbackVersion=0
  vi.mocked(durableRequest).mockImplementation((async()=>({id:'correction',revision:1,feedbackVersion:++feedbackVersion,included:false})) as never)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  for(const name of ['Title a','Title b','Title c']){
    expect(await screen.findByRole('heading',{name})).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  }
  expect(await screen.findByRole('heading',{name:'Title e'})).toBeVisible()
  expect(screen.getByText('From the rest of the document.')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/^Skip/}))
  expect(screen.getByRole('heading',{name:'Title d'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))
  expect(screen.queryByRole('region',{name:'Check first'})).not.toBeInTheDocument()
})

it('shows the one of the rest that follows the third value to check first where one by one meets it',async()=>{
  const values=[linked('a',0,false),linked('b',0,false),linked('c',0,false),linked('e',0,true),linked('f',0,true)]
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...reviewPage(),values,total:5}} as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  const rows=within(await screen.findByRole('region',{name:'Check first'})).getAllByRole('button')
  expect(rows).toHaveLength(4)
  expect(rows[3]).toHaveAccessibleName(/^To check f Title f.*From the rest of the document/)
  expect(screen.getByRole('button',{name:'Show in their place'}).parentElement).toHaveTextContent('3 to check first, plus 1 from the rest')
  fireEvent.click(rows[3]!)
  expect(within(screen.getByRole('region',{name:'Check first'})).getByText('From the rest of the document.')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'Title f'})).toBeVisible()
  expect(screen.getByText('From the rest of the document.')).toBeVisible()
})

it('never counts pre-existing approvals when a saved cut with open values is opened and closed',async()=>{
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page:learningPage('abc',2)} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[],finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:0}]} as never)
  vi.mocked(readValues).mockResolvedValue({...learningPage('',1),finalization:{id:'final',snapshotVersion:1,feedbackVersion:0}} as DurablePage)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)

  expect(within(await screen.findByRole('region',{name:'Check first'})).getByRole('button',{name:/^To check d Title d/})).toBeVisible()
  fireEvent.click(await screen.findByRole('button',{name:'Open finalized review of results 1'}))
  await screen.findByText(/Showing saved results 1/)
  fireEvent.click(screen.getByRole('button',{name:'Show the latest results'}))
  await waitFor(()=>expect(screen.queryByText(/Showing saved results 1/)).toBeNull())
  expect(screen.queryByText(/You approved/)).toBeNull()
  expect(within(screen.getByRole('region',{name:'Check first'})).getByRole('button',{name:/^To check d Title d/})).toBeVisible()
  expect(durableRequest).not.toHaveBeenCalled()
})

it.each([false,true])('advances on all acknowledged decisions, including while reads lag: %s',async(lag)=>{
  const reading={...reviewValue('z',''),recordId:'record-6',path:['records',6,'z'],selectionId:disagreementSelection,modelValue:null,
    disagreement:[{path:[],alternatives:disagreementAlternatives}],correctionCompatibility:'compatible'} as unknown as DurablePage['values'][number]
  const pageWith=(decided:Record<string,'APPROVED'|'REJECTED'>)=>({
    ...reviewPage(1,Object.keys(decided).length),total:7,
    reviewCounts:{required:7,toCheck:7-Object.keys(decided).length,approved:Object.values(decided).filter(a=>a==='APPROVED').length,edited:0,rejected:Object.values(decided).filter(a=>a==='REJECTED').length},
    values:[
      ...[...'abcd'].map((id,record)=>({
        ...linked(id,record,false,false),
        ...(decided[id]?{correction:{id:`c-${id}`,revision:1,decision:{action:decided[id],evidence:[],included:false}}}:{}),
      })),
      ...['e','f'].map((id,offset)=>({
        ...linked(id,offset+4,true,false),
        ...(decided[id]?{correction:{id:`c-${id}`,revision:1,decision:{action:decided[id],evidence:[],included:false}}}:{}),
      })),
      reading,
    ],
  }) as DurablePage
  const decided:Record<string,'APPROVED'|'REJECTED'>={}
  const heldRead=Promise.withResolvers<void>()
  vi.mocked(readDurable).mockImplementation((async()=>{
    if(lag&&Object.keys(decided).length)await heldRead.promise
    return {state:pausedState,page:pageWith({...decided})}
  }) as never)
  vi.mocked(durableRequest).mockImplementation((async(url:string,body?:{action:'APPROVED'|'REJECTED'})=>{
    const id=url.split('/').pop()!
    if(body)decided[id]=body.action
    return {id:`c-${id}`,revision:1,feedbackVersion:Object.keys(decided).length,included:false}
  }) as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  for(const [id,next] of [['a','Title b'],['b','Title c'],['c','Article title or Cited title']] as const) {
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
    expect(await screen.findByRole('heading',{name:next})).toBeVisible()
    expect(decided[id]).toBe('APPROVED')
  }
  if(lag)await act(async()=>heldRead.resolve())
  await waitFor(()=>expect(screen.getByText(/You approved/)).toBeVisible())
  const upNext=within(screen.getByText('Up next').parentElement!).getAllByRole('button').map(button=>button.textContent)
  expect(upNext.slice(0,3).map(text=>text?.match(/Title \w/)?.[0])).toEqual(['Title d','Title e','Title f'])

  // Rejecting an ordinary value brings the settled category back first and opens its remaining value immediately.
  fireEvent.click(within(screen.getByText('Up next').parentElement!).getByRole('button',{name:/Title e/}))
  expect(await screen.findByRole('heading',{name:'Title e'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/^Reject/}))
  expect(await screen.findByRole('heading',{name:'Title d'})).toBeVisible()
})

it('advances to a remaining priority value when a table cell approval settles a soft reason',async()=>{
  const tableNode={id:'items',name:'items',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const}]}
  const tableValue=(cellApproved:boolean)=>({
    id:'t',recordId:'record-2',fieldId:'items',path:['records',2,'items'],selectionId:'original',schemaRevisionId:'schema',
    node:tableNode,modelValue:[{nr:'Cell 1'}],evidence:[],grounding:'grounded',processing:'saved',lineage:[],historicalCorrection:null,
    links:[{resultPath:['records',2,'items',0,'nr'],evidenceAnchorId:'t-nr',verbatim:false,precision:'cell'}],
    approvedCells:cellApproved?[['records',2,'items',0,'nr']]:[],
    reviewRevision:cellApproved?1:0,
    correction:null,
  }) as unknown as DurablePage['values'][number]
  const reading={...reviewValue('z',''),recordId:'record-5',path:['records',5,'z'],selectionId:disagreementSelection,modelValue:null,
    disagreement:[{path:[],alternatives:disagreementAlternatives}],correctionCompatibility:'compatible'} as unknown as DurablePage['values'][number]
  let approvedA=false,approvedB=false,approvedCell=false
  const currentPage=()=>({...reviewPage(1,Number(approvedA)+Number(approvedB)+Number(approvedCell)),total:6,
    reviewCounts:{required:6,toCheck:6-Number(approvedA)-Number(approvedB)-Number(approvedCell),approved:Number(approvedA)+Number(approvedB)+Number(approvedCell),edited:0,rejected:0},
    values:[linked('a',0,false,approvedA),linked('b',1,false,approvedB),tableValue(approvedCell),linked('d',3,false,false),linked('e',4,true,false),reading]}) as DurablePage
  vi.mocked(readDurable).mockImplementation((async()=>({state:pausedState,page:currentPage()})) as never)
  vi.mocked(durableRequest).mockImplementation((async(url:string,body?:unknown)=>{
    if(url.endsWith('/cells')){approvedCell=true;return cellReceipt([{path:['records',2,'items',0,'nr'],state:'approved'}],
      {valueId:'t',action:'APPROVED',tableCounts:{eligible:1,approved:1,edited:0},baseFeedbackVersion:2,feedbackVersion:3})}
    if(!body)return {...currentPage(),values:[tableValue(approvedCell)]}
    const id=url.split('/').pop()!
    if(id==='a')approvedA=true
    if(id==='b')approvedB=true
    return {id:`c-${id}`,revision:1,feedbackVersion:Number(approvedA)+Number(approvedB),included:false}
  }) as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Title b'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Cell 1'})).toBeVisible()
  fireEvent.click(within(screen.getByRole('group',{name:'Decision for items › #1 › nr'})).getByRole('button',{name:'Approve and next'}))
  expect(await screen.findByRole('heading',{name:'Article title or Cited title'})).toBeVisible()
})

it('keeps Catalog records in document order when the last priority category settles with a startPage',async()=>{
  const records=Array.from({length:5},(_,ordinal)=>({ordinal,page:ordinal+1}))
  const startState={...pausedState,status:'COMPLETED',records,recordsFinal:true,
    selection:{...pausedState.selection,resolved:{startPage:5}}}
  let saved=''
  const page=()=>({...reviewPage(1,saved.length),total:5,
    reviewCounts:{required:5,toCheck:5-saved.length,approved:saved.length,edited:0,rejected:0},
    values:[...[...'abcd'].map((id,record)=>linked(id,record,false,saved.includes(id))),linked('e',4,true)]}) as DurablePage
  vi.mocked(readDurable).mockImplementation((async()=>({state:startState,page:page()})) as never)
  vi.mocked(durableRequest).mockImplementation((async()=>{return {id:'correction',revision:1,feedbackVersion:saved.length,included:false}}) as never)
  render(<Results attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  const recordOrder=()=>screen.getAllByRole('region',{name:/^Record \d+,/}).map(section=>section.getAttribute('aria-label')!.match(/^Record \d+/)![0])
  await waitFor(()=>expect(recordOrder()).toEqual(['Record 1','Record 2','Record 3','Record 4','Record 5']))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  for(const [id,next] of [['a','Title b'],['b','Title c'],['c','Title d']] as const) {
    saved+=id
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
    expect(await screen.findByRole('heading',{name:next})).toBeVisible()
  }
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))
  await waitFor(()=>expect(screen.queryByRole('button',{name:/^Show (in their place|them first)$/})).toBeNull())
  expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
  expect(screen.getByText(/You approved/)).toBeVisible()
  expect(recordOrder()).toEqual(['Record 1','Record 2','Record 3','Record 4','Record 5'])
})

it('advances into remaining or returned priority values when polling observes the save before its response',async()=>{
  const reading={...reviewValue('z',''),recordId:'record-6',path:['records',6,'z'],selectionId:disagreementSelection,modelValue:null,
    disagreement:[{path:[],alternatives:disagreementAlternatives}],correctionCompatibility:'compatible'} as unknown as DurablePage['values'][number]
  const pageWith=(decided:Record<string,'APPROVED'|'REJECTED'>)=>({
    ...reviewPage(1,Object.keys(decided).length),total:7,
    reviewCounts:{required:7,toCheck:7-Object.keys(decided).length,approved:Object.values(decided).filter(a=>a==='APPROVED').length,edited:0,rejected:Object.values(decided).filter(a=>a==='REJECTED').length},
    values:[
      ...[...'abcd'].map((id,record)=>({
        ...linked(id,record,false,false),
        ...(decided[id]?{correction:{id:`c-${id}`,revision:1,decision:{action:decided[id],evidence:[],included:false}}}:{}),
      })),
      ...['e','f'].map((id,offset)=>({
        ...linked(id,offset+4,true,false),
        ...(decided[id]?{correction:{id:`c-${id}`,revision:1,decision:{action:decided[id],evidence:[],included:false}}}:{}),
      })),
      reading,
    ],
  }) as DurablePage
  const decided:Record<string,'APPROVED'|'REJECTED'>={}
  const attempt={extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt
  const reader=createDurableReader(attempt)
  vi.mocked(readDurable).mockImplementation((async()=>({
    state:{...pausedState,feedbackVersion:Object.keys(decided).length},
    page:pageWith({...decided}),
  })) as never)
  let heldSave:Promise<unknown>|null=null
  vi.mocked(durableRequest).mockImplementation((async(url:string,body?:{action:'APPROVED'|'REJECTED'})=>{
    const id=url.split('/').pop()!
    if(body)decided[id]=body.action
    if(heldSave){const pending=heldSave;heldSave=null;return pending}
    return {id:`c-${id}`,revision:1,feedbackVersion:Object.keys(decided).length,included:false}
  }) as never)
  render(<Results reader={reader} attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  for(const next of ['Title b','Title c']) {
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
    expect(await screen.findByRole('heading',{name:next})).toBeVisible()
  }

  // Third approval is visible on the server while its save response is still in flight.
  const thirdSave=Promise.withResolvers<unknown>()
  heldSave=thirdSave.promise
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  await screen.findByText('Saving your decision…')
  await act(async()=>{await reader.refresh()})
  expect(screen.queryByText(/You approved/)).toBeNull()

  await act(async()=>{thirdSave.resolve({id:'c-c',revision:1,feedbackVersion:3,included:false})})
  expect(await screen.findByRole('heading',{name:'Article title or Cited title'})).toBeVisible()
  await waitFor(()=>expect(screen.getByText(/You approved/).closest('[role="status"]')).toHaveTextContent(/You approved 3 marked “Not an exact match”/))

  // Same race when rejecting an ordinary value brings the settled category back first.
  fireEvent.click(within(screen.getByText('Up next').parentElement!).getByRole('button',{name:/Title e/}))
  expect(await screen.findByRole('heading',{name:'Title e'})).toBeVisible()
  const rejectSave=Promise.withResolvers<unknown>()
  heldSave=rejectSave.promise
  fireEvent.click(screen.getByRole('button',{name:/^Reject/}))
  await screen.findByText('Saving your decision…')
  await act(async()=>{await reader.refresh()})
  expect(screen.queryByText(/You edited or rejected one/)).toBeNull()

  await act(async()=>{rejectSave.resolve({id:'c-e',revision:1,feedbackVersion:4,included:false})})
  expect(await screen.findByRole('heading',{name:'Title d'})).toBeVisible()
  await waitFor(()=>expect(screen.getByText(/You edited or rejected one/)).toHaveTextContent(/Not an exact match/))
})

it('advances into a remaining priority value when polling observes a table cell approval before its response',async()=>{
  const tableNode={id:'items',name:'items',type:'array' as const,children:[{id:'nr',name:'nr',type:'string' as const}]}
  const tableValue=(cellApproved:boolean)=>({
    id:'t',recordId:'record-2',fieldId:'items',path:['records',2,'items'],selectionId:'original',schemaRevisionId:'schema',
    node:tableNode,modelValue:[{nr:'Cell 1'}],evidence:[],grounding:'grounded',processing:'saved',lineage:[],historicalCorrection:null,
    links:[{resultPath:['records',2,'items',0,'nr'],evidenceAnchorId:'t-nr',verbatim:false,precision:'cell'}],
    approvedCells:cellApproved?[['records',2,'items',0,'nr']]:[],
    reviewRevision:cellApproved?1:0,
    correction:null,
  }) as unknown as DurablePage['values'][number]
  const reading={...reviewValue('z',''),recordId:'record-5',path:['records',5,'z'],selectionId:disagreementSelection,modelValue:null,
    disagreement:[{path:[],alternatives:disagreementAlternatives}],correctionCompatibility:'compatible'} as unknown as DurablePage['values'][number]
  let approvedA=false,approvedB=false,approvedCell=false
  const currentPage=()=>({...reviewPage(1,Number(approvedA)+Number(approvedB)+Number(approvedCell)),total:6,
    reviewCounts:{required:6,toCheck:6-Number(approvedA)-Number(approvedB)-Number(approvedCell),approved:Number(approvedA)+Number(approvedB)+Number(approvedCell),edited:0,rejected:0},
    values:[linked('a',0,false,approvedA),linked('b',1,false,approvedB),tableValue(approvedCell),linked('d',3,false,false),linked('e',4,true,false),reading]}) as DurablePage
  const attempt={extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt
  const reader=createDurableReader(attempt)
  const ackCell=Promise.withResolvers<void>()
  vi.mocked(readDurable).mockImplementation((async()=>({
    state:{...pausedState,feedbackVersion:Number(approvedA)+Number(approvedB)+Number(approvedCell)},
    page:currentPage(),
  })) as never)
  vi.mocked(durableRequest).mockImplementation((async(url:string,body?:unknown)=>{
    if(url.endsWith('/cells')){approvedCell=true;await ackCell.promise;return cellReceipt([{path:['records',2,'items',0,'nr'],state:'approved'}],
      {valueId:'t',action:'APPROVED',tableCounts:{eligible:1,approved:1,edited:0},baseFeedbackVersion:2,feedbackVersion:3})}
    if(!body)throw new Error('Unexpected read: '+url)
    const id=url.split('/').pop()!
    if(id==='a')approvedA=true
    if(id==='b')approvedB=true
    return {id:`c-${id}`,revision:1,feedbackVersion:Number(approvedA)+Number(approvedB),included:false}
  }) as never)
  render(<Results reader={reader} attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Title b'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Cell 1'})).toBeVisible()

  fireEvent.click(within(screen.getByRole('group',{name:'Decision for items › #1 › nr'})).getByRole('button',{name:'Approve and next'}))
  await screen.findByText('Saving your decision…')
  await act(async()=>{await reader.refresh()})
  expect(screen.queryByText(/You approved/)).toBeNull()

  await act(async()=>{ackCell.resolve()})
  expect(await screen.findByRole('heading',{name:'Article title or Cited title'})).toBeVisible()
  await waitFor(()=>expect(screen.getByText(/You approved/).closest('[role="status"]')).toHaveTextContent(/You approved 3 marked “Not an exact match”/))
})

it('does not count approvals saved while a resumed run is RUNNING when it completes, even if state arrives before values',async()=>{
  const fivePage=(approved='',snapshotVersion=1)=>({...reviewPage(snapshotVersion,approved.length),total:6,
    reviewCounts:{required:6,toCheck:6-approved.length,approved:approved.length,edited:0,rejected:0},
    values:[...[...'abcdx'].map((id,record)=>linked(id,record,false,approved.includes(id))),linked('e',5,true)]}) as DurablePage
  let status:'PAUSED'|'RUNNING'|'COMPLETED'='PAUSED'
  let snapshotVersion=1
  let saved=''
  const attempt={extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt
  const reader=createDurableReader(attempt)
  vi.mocked(readDurable).mockImplementation(async(_id,_signal,_previous,_pages,onState)=>{
    const state={...pausedState,status,snapshotVersion,feedbackVersion:saved.length} as never
    onState?.(state)
    return {state,page:fivePage(saved,snapshotVersion)}
  })
  vi.mocked(durableRequest).mockImplementation((async(url:string)=>{
    const id=url.split('/').pop()!
    saved+=id
    return {id:`c-${id}`,revision:1,feedbackVersion:saved.length,included:false}
  }) as never)
  render(<Results reader={reader} attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  expect(within(await screen.findByRole('region',{name:'Check first'})).getByRole('button',{name:/^To check a Title a/})).toBeVisible()

  // Resume run: learning turns off while RUNNING; approvals a, b, c made during RUNNING must not count when it completes.
  status='RUNNING'
  await act(async()=>{await reader.refresh()})
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  for(const next of ['Title b','Title c','Title d']) {
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
    expect(await screen.findByRole('heading',{name:next})).toBeVisible()
  }
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))

  // Simulate readDurable's onState publishing COMPLETED before readValues delivers the updated page.
  const completionPage=Promise.withResolvers<DurablePage>()
  vi.mocked(readDurable).mockImplementationOnce(async(_id,_signal,_previous,_pages,onState)=>{
    const state={...pausedState,status:'COMPLETED',snapshotVersion:2,feedbackVersion:saved.length} as never
    onState?.(state)
    const page=await completionPage.promise
    return {state,page}
  })
  status='COMPLETED'
  snapshotVersion=2
  const refreshing=reader.refresh()
  await screen.findByText('Completed')
  await act(async()=>{
    completionPage.resolve(fivePage(saved,2))
    await refreshing
  })
  expect(screen.queryByText(/You approved/)).toBeNull()
  expect(within(screen.getByRole('region',{name:'Check first'})).getByRole('button',{name:/^To check d Title d/})).toBeVisible()
})

it('preserves prior valid approvals across a resumed run while ignoring approvals saved while RUNNING',async()=>{
  const fivePage=(approved='',snapshotVersion=1)=>({...reviewPage(snapshotVersion,approved.length),total:6,
    reviewCounts:{required:6,toCheck:6-approved.length,approved:approved.length,edited:0,rejected:0},
    values:[...[...'abcdx'].map((id,record)=>linked(id,record,false,approved.includes(id))),linked('e',5,true)]}) as DurablePage
  let status:'PAUSED'|'RUNNING'|'COMPLETED'='PAUSED'
  let saved=''
  const attempt={extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt
  const reader=createDurableReader(attempt)
  vi.mocked(readDurable).mockImplementation((async()=>({
    state:{...pausedState,status,feedbackVersion:saved.length},
    page:fivePage(saved),
  })) as never)
  vi.mocked(durableRequest).mockImplementation((async(url:string)=>{
    const id=url.split('/').pop()!
    saved+=id
    return {id:`c-${id}`,revision:1,feedbackVersion:saved.length,included:false}
  }) as never)
  render(<Results reader={reader} attempt={attempt} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  // Approve a, b while PAUSED (valid learning: 2 earned).
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  for(const next of ['Title b','Title c']) {
    fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
    expect(await screen.findByRole('heading',{name:next})).toBeVisible()
  }

  // Resume run: approve c while RUNNING (must NOT earn).
  status='RUNNING'
  await act(async()=>{await reader.refresh()})
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Title d'})).toBeVisible()

  // Run completes: still only 2 valid approvals, so d stays prioritized and no settled notice appears.
  status='COMPLETED'
  await act(async()=>{await reader.refresh()})
  expect(screen.queryByText(/You approved/)).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))
  expect(within(screen.getByRole('region',{name:'Check first'})).getByRole('button',{name:/^To check d Title d/})).toBeVisible()

  // Approving d while COMPLETED reaches 3 earned approvals (a, b, d) and settles the remaining value x.
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  await waitFor(()=>expect(screen.getByText(/You approved/).closest('[role="status"]')).toHaveTextContent(/You approved 3 marked “Not an exact match”/))
})

it('uses acknowledged eligibility for Skip, Up next and re-entry while reads are held',async()=>{
  const page=reviewPage()
  page.values[2]={...page.values[2]!,recordId:'second',path:['records',1,'c']}
  const reload=Promise.withResolvers<{state:typeof pausedState;page:DurablePage}>()
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page} as never).mockReturnValue(reload.promise as never)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction-a',revision:1,feedbackVersion:1,included:false})
  const reader=createDurableReader(article)
  render(<Results reader={reader} attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Second title'})).toBeVisible()
  expect(screen.queryByText('First title')).toBeNull()
  expect(screen.getByText('c').parentElement).toHaveTextContent('Third title')
  expect(screen.getByText('Check first').parentElement).toHaveTextContent('Check first · 2 left in all')
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Third title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Leave one-by-one review/}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'Third title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  // The complete queue still anchors Previous after the acknowledged revision is observed.
  const saved={...page,feedbackVersion:1,values:page.values.map(value=>value.id==='a'?{...value,
    correction:{revision:1,decision:{action:'APPROVED',value:value.modelValue,included:false,evidence:[]}}}:value)} as DurablePage
  await act(async()=>reload.resolve({state:pausedState,page:saved}))
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  expect(screen.getByRole('button',{name:'Undo'})).toBeEnabled()
  expect(durableRequest).toHaveBeenCalledTimes(1)
})

it('retains the response revision after conflict recovery and ignores older reads until that revision arrives',async()=>{
  const page=reviewPage(),older=Promise.withResolvers<{state:typeof pausedState;page:DurablePage}>()
  const later=Promise.withResolvers<{state:typeof pausedState;page:DurablePage}>()
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page} as never).mockReturnValueOnce(older.promise as never).mockReturnValue(later.promise as never)
  const revision1={...page.values[0]!,correction:{revision:1,decision:{action:'APPROVED',value:'First title',included:false,evidence:[]}}} as DurablePage['values'][number]
  vi.mocked(durableRequest).mockRejectedValueOnce(new Error('Another view saved a newer correction.'))
    .mockResolvedValueOnce({...page,feedbackVersion:1,values:[revision1]})
    .mockResolvedValue({id:'correction-a-2',revision:2,feedbackVersion:2,included:false})
  const reader=createDurableReader(article)
  render(<Results reader={reader} attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/^Edit/}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'My corrected title'}})
  fireEvent.click(screen.getByRole('button',{name:'Save and next'}))
  await screen.findByRole('alert')
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('My corrected title')
  fireEvent.click(screen.getByRole('button',{name:'Reload saved decision · keep my draft'}))
  await screen.findByRole('region',{name:'Compare saved value and draft'})
  await waitFor(()=>expect(screen.getByRole('button',{name:'Save and next'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'Save and next'}))
  expect(await screen.findByRole('heading',{name:'Second title'})).toBeVisible()
  expect(durableRequest).toHaveBeenLastCalledWith(expect.stringContaining('/values/a'),expect.objectContaining({expectedRevision:1}))
  await act(async()=>older.resolve({state:pausedState,page:{...page,feedbackVersion:1,values:[revision1,...page.values.slice(1)]}}))
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Third title'})).toBeVisible()
  const revision2={...revision1,correction:{...revision1.correction!,revision:2}}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,feedbackVersion:2,values:[revision2,...page.values.slice(1)]}} as never)
  await act(async()=>{await reader.refresh()})
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  expect(screen.getByRole('button',{name:'Undo'})).toBeEnabled()
})

it('keeps Undo to PENDING protected through stale reads, then makes the value reviewable again',async()=>{
  const page=reviewPage(1,1)
  page.values[0]={...page.values[0]!,correction:{revision:1,decision:{action:'APPROVED',value:'First title',included:false,evidence:[]}}}
  const stale=Promise.withResolvers<{state:typeof pausedState;page:DurablePage}>()
  vi.mocked(readDurable).mockResolvedValueOnce({state:pausedState,page} as never).mockReturnValue(stale.promise as never)
  vi.mocked(durableRequest).mockResolvedValueOnce({corrections:[]}).mockResolvedValueOnce({id:'undo-a',revision:2,feedbackVersion:2,included:false})
  const reader=createDurableReader(article)
  render(<Results reader={reader} attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/Approved a/}))
  fireEvent.click(screen.getByRole('button',{name:'Undo'}))
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Undo'})).toBeNull())
  fireEvent.click(screen.getByRole('button',{name:/Approved a/}))
  expect(screen.queryByRole('region',{name:'Review a'})).toBeNull()
  await act(async()=>stale.resolve({state:pausedState,page}))
  fireEvent.click(screen.getByRole('button',{name:/Approved a/}))
  expect(screen.queryByRole('region',{name:'Review a'})).toBeNull()
  const pending={...page.values[0]!,correction:{revision:2,decision:{action:'PENDING',value:'First title',included:false,evidence:[]}}} as DurablePage['values'][number]
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,feedbackVersion:2,values:[pending,...page.values.slice(1)]}} as never)
  await act(async()=>{await reader.refresh()})
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  expect(screen.getByRole('button',{name:/Approve and next/})).toBeEnabled()
})

it('keeps an explicitly opened historical decision cut when a correction finishes, and retains live protection on return',async()=>{
  const page=reviewPage(2),save=Promise.withResolvers<unknown>()
  const historical={...reviewPage(1),finalization:{id:'final',snapshotVersion:1,feedbackVersion:0}}
  vi.mocked(readDurable).mockResolvedValueOnce({state:{...pausedState,snapshotVersion:2},page} as never).mockReturnValue(new Promise(()=>{}))
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[],
    finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:0}]} as never)
  vi.mocked(readValues).mockResolvedValue(historical as DurablePage)
  vi.mocked(durableRequest).mockReturnValue(save.promise)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  await screen.findByText('Saving your decision…')
  fireEvent.click(await screen.findByRole('button',{name:'Open finalized review of results 1'}))
  await screen.findByText(/Showing saved results 1 · reviewed/)
  await act(async()=>save.resolve({id:'correction-a',revision:1,feedbackVersion:1,included:false}))
  expect(screen.getByText(/Showing saved results 1 · reviewed/)).toBeVisible()
  expect(readValues).toHaveBeenCalledOnce()
  expect(readValues).toHaveBeenCalledWith('extraction',{snapshotVersion:1,feedbackVersion:0})
  fireEvent.click(screen.getByRole('button',{name:'Show the latest results'}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(screen.queryByText('First title')).toBeNull()
})

it('keeps the chosen historical cut when a live draft opens during its pending read',async()=>{
  const page=reviewPage(2),save=Promise.withResolvers<unknown>(),historicalRead=Promise.withResolvers<DurablePage>()
  const historical={...reviewPage(1),finalization:{id:'final',snapshotVersion:1,feedbackVersion:0}}
  vi.mocked(readDurable).mockResolvedValueOnce({state:{...pausedState,snapshotVersion:2},page} as never).mockReturnValue(new Promise(()=>{}))
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[],
    finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:0}]} as never)
  vi.mocked(readValues).mockReturnValue(historicalRead.promise)
  vi.mocked(durableRequest).mockReturnValue(save.promise)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Open finalized review of results 1'}))
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  await screen.findByText('Saving your decision…')
  await act(async()=>historicalRead.resolve(historical as DurablePage))
  await screen.findByText(/Showing saved results 1 · reviewed/)
  await act(async()=>save.resolve({id:'correction-a',revision:1,feedbackVersion:1,included:false}))
  expect(screen.getByText(/Showing saved results 1 · reviewed/)).toBeVisible()
  expect(readValues).toHaveBeenCalledOnce()
  expect(readValues).toHaveBeenCalledWith('extraction',{snapshotVersion:1,feedbackVersion:0})
  fireEvent.click(screen.getByRole('button',{name:'Show the latest results'}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(screen.queryByText('First title')).toBeNull()
})

it('preserves an editable draft when returning from a finalized history view', async () => {
  const live = reviewPage(2, 1)
  const historical = {
    ...reviewPage(1),
    finalization: { id: 'final', snapshotVersion: 1, feedbackVersion: 0 },
  } as DurablePage
  vi.mocked(readDurable).mockResolvedValue({ state: { ...pausedState, snapshotVersion: 2 }, page: live } as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({
    selections: [], snapshots: [], finalizations: [historical.finalization],
  } as never)
  vi.mocked(readValues).mockResolvedValue(historical)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={() => {}}
    historySlot={historySlot()} historyShown />)

  fireEvent.click(await screen.findByRole('button', { name: /^To check a First title/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Reviewed value' }), { target: { value: 'My live draft' } })
  fireEvent.click(await screen.findByRole('button', { name: 'Open finalized review of results 1' }))
  await screen.findByText(/Showing saved results 1 · reviewed/)
  fireEvent.click(screen.getByRole('button', { name: 'Show the latest results' }))

  expect(screen.getByRole('textbox', { name: 'Reviewed value' })).toHaveValue('My live draft')
  expect(durableRequest).not.toHaveBeenCalled()
})

it('protects decisions on a pinned live snapshot until its own read catches up, even when the latest read has observed them',async()=>{
  const latest=reviewPage(2),page=reviewPage(1)
  page.values[2]={...page.values[2]!,recordId:'second',path:['records',1,'c']}
  const pinnedRead=Promise.withResolvers<DurablePage>()
  vi.mocked(readDurable).mockResolvedValueOnce({state:{...pausedState,snapshotVersion:2},page:latest} as never)
    .mockReturnValue(new Promise(()=>{}))
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:3}]} as never)
  vi.mocked(readValues).mockResolvedValueOnce(page).mockReturnValue(pinnedRead.promise)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction-a',revision:1,feedbackVersion:1,included:false})
  const reader=createDurableReader(article)
  render(<Results reader={reader} attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  await screen.findByText(/Showing saved results 1/)
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  const approved={...page.values[0]!,correction:{revision:1,decision:{action:'APPROVED',value:'First title',included:false,evidence:[]}}} as DurablePage['values'][number]
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page:{...latest,feedbackVersion:1,values:[approved,...latest.values.slice(1)]}} as never)
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Second title'})).toBeVisible()
  await act(async()=>{await reader.refresh()})
  expect(screen.queryByText('First title')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Third title'})).toBeVisible()
  await act(async()=>pinnedRead.resolve({...page,feedbackVersion:1,values:[approved,...page.values.slice(1)]}))
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'First title'})).toBeVisible()
  expect(screen.getByRole('button',{name:'Undo'})).toBeEnabled()
})

it.each(['pending','failed'] as const)('keeps the shown live page protected while a historical read is %s',async outcome=>{
  const page=reviewPage(2),historicalRead=Promise.withResolvers<DurablePage>()
  const historical={...reviewPage(1),values:[{...page.values[0]!,modelValue:'Historical first title'},...page.values.slice(1)],
    finalization:{id:'final',snapshotVersion:1,feedbackVersion:0}} as DurablePage
  vi.mocked(readDurable).mockResolvedValueOnce({state:{...pausedState,snapshotVersion:2},page} as never)
    .mockReturnValue(new Promise(()=>{}))
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],snapshots:[],
    finalizations:[{id:'final',snapshotVersion:1,feedbackVersion:0}]} as never)
  vi.mocked(readValues).mockReturnValueOnce(historicalRead.promise).mockResolvedValue(historical)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction-a',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  fireEvent.click(screen.getByRole('button',{name:/Approve and next/}))
  expect(await screen.findByRole('heading',{name:'Second title'})).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  const openHistorical=await screen.findByRole('button',{name:'Open finalized review of results 1'})
  fireEvent.click(openHistorical)
  expect(readValues).toHaveBeenCalledOnce()
  if(outcome==='failed'){
    await act(async()=>historicalRead.reject(new Error('Historical results unavailable.')))
    expect(screen.getByRole('alert')).toHaveTextContent('Historical results unavailable.')
  }
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'Second title'})).toBeVisible()
  expect(screen.queryByText('First title')).toBeNull()
  expect(screen.queryByText(/Showing saved results 1/)).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/^Skip\b/}))
  expect(screen.getByRole('heading',{name:'Third title'})).toBeVisible()
  expect(durableRequest).toHaveBeenCalledOnce()
  // Only an accepted historical response can replace the shown page and its review policy.
  if(outcome==='pending')await act(async()=>historicalRead.resolve(historical))
  else{
    fireEvent.click(openHistorical)
    await screen.findByText(/Showing saved results 1/)
  }
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  fireEvent.click(screen.getByRole('button',{name:/Previous/}))
  expect(screen.getByRole('heading',{name:'Historical first title'})).toBeVisible()
})

it('shows the changes the chat proposes on their values, opening their record, until they are saved or discarded (ADR 0035)', async () => {
  vi.mocked(readDurable).mockResolvedValue({state: pausedState, page: reviewPage()} as never)
  const attempt = {extractionId: 'extraction', strategy: 'CATALOG'} as ExtractionAttempt
  const shown = (proposed: ComponentProps<typeof DurableResults>['proposed']) =>
    <Results attempt={attempt} document={null} currentSchema={null} onEvidence={() => {}} proposed={proposed}/>
  const view = render(shown(null))
  expect(await screen.findByText('Second title')).toBeVisible()
  // In document order the researcher folds the record away; a proposal opens it again.
  fireEvent.click(screen.getByRole('button', {name: 'Show in their place'}))
  const record = screen.getByRole('button', {expanded: true, name: /Record 1/})
  fireEvent.click(record)
  expect(screen.queryByText('Second title')).toBeNull()
  const changes = new Map([
    ['b', {action: 'EDITED' as const, current: 'Second title', value: 'Changed title'}],
    ['c', {action: 'REJECTED' as const, current: 'Third title'}],
  ])
  view.rerender(shown({key: 1, extractionId: 'extraction', changes}))
  expect(screen.getByText('Second title', {selector: 's'})).toHaveClass('text-danger')
  expect(screen.getByText('Changed title')).toHaveClass('text-green')
  expect(screen.getByText('Third title', {selector: 's'})).toBeVisible()
  expect(screen.getByText('rejected')).toBeVisible()
  expect(screen.getByRole('button', {name: /To check a First title/})).toBeVisible()
  // Another Extraction's proposal, or none, shows nothing.
  view.rerender(shown({key: 1, extractionId: 'other', changes}))
  expect(screen.queryByText('Changed title')).toBeNull()
  view.rerender(shown(null))
  expect(screen.queryByText('rejected')).toBeNull()
  expect(screen.getByText('Second title')).not.toHaveClass('text-danger')
})

it('E edits an unreviewed cell of a value approved as a whole, as its Edit button says',async()=>{
  const page=skeletPage({revision:1,decision:{action:'APPROVED',included:false,evidence:[]}},[skeletArt,{...skeletNote,verbatim:true}])
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Review one by one'}))
  const card=within(screen.getByRole('region',{name:'Review skelet'}))
  const cell=card.getByRole('button',{name:new RegExp('^'+noteCell+': Tooth')})
  if(cell.getAttribute('aria-pressed')!=='true')fireEvent.click(cell)
  fireEvent.keyDown(card.getByRole('heading',{name:'Tooth'}),{key:'e'})
  expect(await card.findByRole('textbox',{name:'Reviewed value'})).toHaveValue('Tooth')
})

it.each([['edited',false],['approved',false],['edited',true],['approved',true]] as const)(
  'E on an already %s cell never starts a whole-value edit (table complete: %s)',async (status,complete)=>{
  const path=cellPath('note')
  const approvedCells=status==='approved'?[path]:[]
  if(complete)approvedCells.push(cellPath('nr'))
  const editedCells=status==='edited'?[{path,value:'Molar'}]:[]
  const page=skeletPage({revision:1,feedbackVersion:1,decision:{action:complete?'APPROVED':'PENDING',approvedCells,editedCells,evidence:[],included:false}})
  page.feedbackVersion=1
  page.values[0]={...page.values[0]!,modelValue:{art:null,dele:[{nr:'1',note:'Tooth'}]},reviewRevision:1,approvedCells,editedCells}
  page.values.push(reviewPage().values[1]!)
  page.total=2
  page.reviewCounts={required:2,approved:Number(complete),edited:0,rejected:0,toCheck:complete?1:2}
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},page} as never)
  const saves=cellSaves(page),selection=createSelectionChannel()
  selection.select('v1',true,'extraction')
  render(<Results attempt={article} document={null} currentSchema={null} selection={selection} onEvidence={()=>{}}/>)
  const saved=status==='edited'?'Molar':'Tooth'
  const inList=await screen.findByRole('button',{name:`${noteCell}: ${saved}, ${status}`})
  fireEvent.click(inList)
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  const card=within(screen.getByRole('region',{name:'Review skelet'}))
  fireEvent.keyDown(card.getByRole('heading',{name:saved}),{key:'e'})
  if(status==='approved'){
    expect(card.queryByRole('textbox',{name:'Reviewed value'})).toBeNull()
    expect(card.getByRole('button',{name:'Undo approval'})).toBeEnabled()
    expect(saves).toHaveLength(0)
  }else{
    const decision=within(card.getByRole('group',{name:`Decision for ${noteCell}`}))
    const input=decision.getByRole('textbox',{name:'Reviewed value'})
    expect(input).toHaveValue('Molar')
    fireEvent.change(input,{target:{value:'Upper molar'}})
    fireEvent.click(decision.getByRole('button',{name:'Save and next'}))
    expect(saves).toEqual([{snapshotVersion:1,expectedRevision:1,path,value:'Upper molar'}])
    await act(async()=>{})
  }
})

it('a whole edit after a cell decision starts as guidance, as any whole edit does',()=>{
  const cells={revision:2,decision:{action:'PENDING',included:false,evidence:[],approvedCells:[],editedCells:[{path:cellPath('note'),value:'Molar'}]}}
  const value={...skeletPage(cells).values[0],editedCells:cells.decision.editedCells}
  expect(reviewDraft(value as never).included).toBe(true)
  // A whole decision saved as not included keeps that choice.
  expect(reviewDraft({...value,correction:{revision:3,decision:{action:'EDITED',value:{art:'Human',dele:[]},included:false,evidence:[]}}} as never).included).toBe(false)
})

it('does not advertise Enter to save a whole group or table, whose editor breaks the line',async()=>{
  await openSkelet()
  fireEvent.click(within(screen.getByRole('group',{name:'Decision for skelet'})).getByRole('button',{name:'Edit'}))
  expect(screen.getByRole('button',{name:'Save edit'})).not.toHaveAttribute('title')
})

it('keeps the value typed for a cell when its save is refused, through the reload of the saved cells',async()=>{
  const {page}=await openSkelet()
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},
    page:{...page,feedbackVersion:1,values:[{...page.values[0],reviewRevision:1}]}} as never)
  vi.mocked(durableRequest).mockRejectedValueOnce(new ApiRequestError('Another view saved a newer correction.',409,'conflict'))
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  fireEvent.click(within(screen.getByRole('group',{name:'Decision for skelet › dele › #1 › note'})).getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Molar'}})
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  expect(await screen.findByText('Another view saved a newer correction.')).toBeVisible()
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Molar')
  // What is typed after the refusal is what the reload keeps.
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Upper molar'}})
  fireEvent.click(screen.getByRole('button',{name:'Reload saved cells'}))
  await waitFor(()=>expect(screen.queryByText('Another view saved a newer correction.')).toBeNull())
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Upper molar')
})

it('gives the saved cell the keyboard focus its editor held, in the list',async()=>{
  const {page}=await openSkelet()
  cellSaves(page)
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  fireEvent.click(within(screen.getByRole('group',{name:'Decision for skelet › dele › #1 › note'})).getByRole('button',{name:'Edit'}))
  const input=screen.getByRole('textbox',{name:'Reviewed value'})
  input.focus()
  fireEvent.change(input,{target:{value:'Molar'}})
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  await waitFor(()=>expect(screen.getByRole('button',{name:'skelet › dele › #1 › note: Molar, edited'})).toHaveFocus())
})

it('names the passage of an edited cell as what was extracted there, never as the reviewed table',async()=>{
  const page=skeletPage(null),path=cellPath('note')
  const value={...page.values[0],editedCells:[{path,value:'Molar'}]}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,values:[value]}} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={article} document={null} currentSchema={null} selection={selection} onEvidence={()=>{}}/>)
  await waitFor(()=>expect(selection.snapshot().marks?.savedLinks?.length).toBeGreaterThan(0))
  const marks=selection.snapshot().marks!
  const mark=marks.savedLinks!.find(saved=>JSON.stringify(saved.link.resultPath)===JSON.stringify(path))!
  expect(mark.key).toBe(value.id+'#'+JSON.stringify(path))
  expect(marks.describe.get(mark.key)).toMatchObject({name:'skelet › dele › #1 › note (extracted)',value:'Tooth',word:null})
})

it('gives the cell the keyboard focus its Undo held, in the list',async()=>{
  const path=cellPath('note')
  const page=skeletPage(null),edited={...page.values[0],approvedCells:[],editedCells:[{path,value:'Molar'}],reviewRevision:1}
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...page,values:[edited]}} as never)
  const selection=createSelectionChannel()
  selection.select('v1',true,'extraction')
  render(<Results attempt={article} document={null} currentSchema={null} selection={selection} onEvidence={()=>{}}/>)
  await screen.findByRole('region',{name:'Review skelet'})
  vi.mocked(durableRequest).mockResolvedValue(cellReceipt([{path,state:'pending'}],{baseRevision:1,revision:2}))
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Molar, edited'}))
  const undo=within(screen.getByRole('group',{name:'Decision for skelet › dele › #1 › note'})).getByRole('button',{name:'Undo edit'})
  undo.focus()
  fireEvent.click(undo)
  await waitFor(()=>expect(screen.getByRole('button',{name:/^skelet › dele › #1 › note: Tooth/})).toHaveFocus())
})

it('keeps what was typed for a cell through the undo of an approval another view made',async()=>{
  const {page}=await openSkelet()
  const path=cellPath('note')
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},
    page:{...page,feedbackVersion:1,values:[{...page.values[0],approvedCells:[path],reviewRevision:1}]}} as never)
  vi.mocked(durableRequest).mockRejectedValueOnce(new ApiRequestError('Another view saved a newer correction.',409,'conflict'))
    .mockResolvedValue(cellReceipt([{path,state:'pending'}],{baseRevision:1,revision:2,baseFeedbackVersion:1,feedbackVersion:2}))
  fireEvent.click(screen.getByRole('button',{name:'skelet › dele › #1 › note: Tooth'}))
  fireEvent.click(within(screen.getByRole('group',{name:'Decision for skelet › dele › #1 › note'})).getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Upper molar'}})
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  await screen.findByText('Another view saved a newer correction.')
  fireEvent.click(screen.getByRole('button',{name:'Reload saved cells'}))
  // The cell is approved by the other view: its approval is undone first, and the draft is still there after.
  fireEvent.click(await screen.findByRole('button',{name:'Undo approval'}))
  await waitFor(()=>expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Upper molar'))
})

const editNote=(text:string)=> {
  fireEvent.click(screen.getByRole('button',{name:`${noteCell}: Tooth`}))
  fireEvent.click(within(screen.getByRole('group',{name:`Decision for ${noteCell}`})).getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:text}})
}

it.each([false,true])('checks a lost write response without repeating it, including after a failed recovery read: %s',async failFirst=>{
  const {page}=await openSkelet()
  vi.mocked(durableRequest).mockRejectedValueOnce(new TypeError('Failed to fetch'))
  if(failFirst)vi.mocked(readDurable).mockRejectedValueOnce(new TypeError('Failed to fetch'))
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},page:{...page,feedbackVersion:1,
    values:[{...page.values[0],editedCells:[{path:cellPath('note'),value:'Molar'}],reviewRevision:1}]}} as never)
  editNote('Molar')
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  if(failFirst){
    await screen.findByText(/Saved cells could not be synchronized/)
    fireEvent.click(screen.getByRole('button',{name:'Reload saved result'}))
  }
  expect(await screen.findByText(/The saved cells match your change/)).toBeVisible()
  expect(await screen.findByText('Saved value: Molar')).toBeVisible()
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Molar')
  expect(durableRequest).toHaveBeenCalledOnce()
  expect(readDurable).toHaveBeenCalledTimes(failFirst?3:2)
})

it('preserves new text entered after switching review mode while a cell save was in flight',async()=>{
  const {page}=await openSkelet(), gate=Promise.withResolvers<void>()
  const saves=cellSaves(page,gate.promise)
  editNote('Molar')
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  const editing=screen.queryByRole('textbox',{name:'Reviewed value'})
  if(!editing) fireEvent.click(within(screen.getByRole('group',{name:`Decision for ${noteCell}`})).getByRole('button',{name:/^Edit/}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Upper molar'}})
  await act(async()=>gate.resolve())
  expect(await screen.findByText('Saved value: Molar')).toBeVisible()
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Upper molar')
  expect(saves).toHaveLength(1)
})

it('leaves the text kept for a cell alone when Escape is pressed while its editor is not shown',async()=>{
  const drafts=createCellDrafts(),{page,marks}=await openSkelet(null,undefined,false,drafts)
  const note=marks().savedLinks!.find(saved=>saved.link===skeletNote)!.key,path=cellPath('note')
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},
    page:{...page,feedbackVersion:1,values:[{...page.values[0],approvedCells:[path],reviewRevision:1}]}} as never)
  vi.mocked(durableRequest).mockRejectedValueOnce(new ApiRequestError('Another view saved a newer correction.',409,'conflict'))
  fireEvent.click(screen.getByRole('button',{name:'Review one by one'}))
  editNote('Upper molar')
  fireEvent.click(screen.getByRole('button',{name:'Save and next'}))
  await screen.findByText('Another view saved a newer correction.')
  fireEvent.click(screen.getByRole('button',{name:'Reload saved cells'}))
  // The other view approved the cell: its editor is hidden behind Undo approval, so Escape has no edit to cancel.
  fireEvent.keyDown(await screen.findByRole('button',{name:'Undo approval'}),{key:'Escape'})
  expect(drafts.get(draftScope('extraction',1),note)).toBe('Upper molar')
})

it('keeps what is typed for a cell when Results is mounted anew with the same drafts',async()=>{
  // Document History opens another review cut of the Extraction and comes back: the rail mounts Results anew each time.
  const drafts=createCellDrafts(),first=await openSkelet(null,undefined,false,drafts)
  editNote('Mol')
  first.view.unmount()
  await openSkelet(null,undefined,false,drafts)
  fireEvent.click(screen.getByRole('button',{name:`${noteCell}: Tooth`}))
  fireEvent.click(within(screen.getByRole('group',{name:`Decision for ${noteCell}`})).getByRole('button',{name:'Edit'}))
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Mol')
})

it('closes the cell editor in History and restores its draft only for the original snapshot',async()=>{
  const live=skeletPage(null,undefined,2),drafts=createCellDrafts(),selection=createSelectionChannel()
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page:live} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:1},{id:'two',version:2,valueCount:1}]} as never)
  vi.mocked(readValues).mockResolvedValue(skeletPage())
  const saves=cellSaves(live)
  render(<Results drafts={drafts} selection={selection} attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:/^To check skelet (?!›)/}))
  editNote('Molar')
  const note=selection.snapshot().marks!.savedLinks!.find(saved=>saved.link===skeletNote)!.key
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  await screen.findByText(/Showing saved results 1/)
  expect(screen.queryByRole('textbox',{name:'Reviewed value'})).toBeNull()
  expect(saves).toHaveLength(0)
  expect(drafts.get(draftScope('extraction',2),note)).toBe('Molar')
  fireEvent.click(screen.getByRole('button',{name:'Show the latest results'}))
  fireEvent.click(await screen.findByRole('button',{name:/^To check skelet (?!›)/}))
  fireEvent.click(screen.getByRole('button',{name:`${noteCell}: Tooth`}))
  fireEvent.click(within(screen.getByRole('group',{name:`Decision for ${noteCell}`})).getByRole('button',{name:'Edit'}))
  expect(screen.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Molar')
  fireEvent.click(screen.getByRole('button',{name:'Save'}))
  await waitFor(()=>expect(saves).toEqual([expect.objectContaining({snapshotVersion:2,path:cellPath('note'),value:'Molar'})]))
})

it('keeps a whole-value edit on the revision it was typed against when another view saves the value meanwhile',async()=>{
  const page=reviewPage()
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page} as never)
  vi.mocked(durableRequest).mockRejectedValue(new Error('Another view saved a newer correction.'))
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:/^To check a First title/}))
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Reviewed value'}),{target:{value:'Mine'}})
  const theirs={...page.values[0]!,correction:{revision:1,decision:{action:'EDITED',value:'Theirs',included:true,evidence:[]}}}
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},page:{...page,feedbackVersion:1,values:[theirs,...page.values.slice(1)]}} as never)
  fireEvent.focus(window)
  await waitFor(()=>expect(readDurable).toHaveBeenCalledTimes(2))
  await act(async()=>{})
  // The save replaces the whole field: it is refused, as before, rather than silently replacing the other view's value.
  fireEvent.click(screen.getByRole('button',{name:'Save edit'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/values/a',expect.objectContaining({expectedRevision:0,value:'Mine'})))
  expect(await screen.findByText('Another view saved a newer correction.')).toBeVisible()
})

it('reads an opened result again after a read that failed, so Export does not wait for good',async()=>{
  const page=reviewPage(1)
  const approved={...page.values[0]!,correction:{revision:1,decision:{action:'APPROVED',value:'First title',included:false,evidence:[]}}}
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,snapshotVersion:2},page:reviewPage(2)} as never)
  vi.mocked(readDurableHistorySummary).mockResolvedValue({selections:[],finalizations:[],snapshots:[{id:'one',version:1,valueCount:3}]} as never)
  vi.mocked(readValues).mockResolvedValueOnce(page).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValue({...page,feedbackVersion:1,values:[approved,...page.values.slice(1)]} as DurablePage)
  vi.mocked(durableRequest).mockResolvedValue({id:'correction-a',revision:1,feedbackVersion:1,included:false})
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  fireEvent.click(await screen.findByRole('button',{name:'Open results 1'}))
  await screen.findByText(/Showing saved results 1/)
  fireEvent.click(screen.getByRole('button',{name:/^To check a First title/}))
  fireEvent.click(screen.getByRole('button',{name:'Approve'}))
  await waitFor(()=>expect(readValues).toHaveBeenCalledTimes(2))
  fireEvent.click(screen.getByRole('button',{name:'More result actions'}))
  expect(screen.getByRole('menuitem',{name:'Export…'})).toBeDisabled()
  await waitFor(()=>expect(screen.getByRole('menuitem',{name:'Export…'})).toBeEnabled(),{timeout:4000})
  expect(readValues).toHaveBeenCalledTimes(3)
})

it('shows in the open review what another view saved for its value, and goes on from that revision',async()=>{
  const {page}=await openSkelet()
  const path=cellPath('note')
  fireEvent.click(screen.getByRole('button',{name:`${noteCell}: Tooth`}))
  vi.mocked(readDurable).mockResolvedValue({state:{...pausedState,feedbackVersion:1},
    page:{...page,feedbackVersion:1,values:[{...page.values[0],approvedCells:[path],reviewRevision:1}]}} as never)
  fireEvent.focus(window)
  // The cell stays picked and shows the other view's approval; its undo is saved against the revision read.
  expect(await screen.findByRole('button',{name:`${noteCell}: Tooth, approved`})).toHaveAttribute('aria-pressed','true')
  vi.mocked(durableRequest).mockResolvedValue(cellReceipt([{path,state:'pending'}],{baseRevision:1,revision:2,baseFeedbackVersion:1,feedbackVersion:2}))
  fireEvent.click(screen.getByRole('button',{name:'Undo approval'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith(expect.stringMatching(/\/cells$/),{snapshotVersion:1,expectedRevision:1,path,approved:false}))
})

it('shows compact caveat pills only on dashed-amber Check first rows, never on source facts, samples, or Show in their place',async()=>{
  const anchor='a1'
  const link=(field:string,verbatim=true)=>([{resultPath:['records',0,field],evidenceAnchorId:anchor,verbatim}])
  const make=(id:string,value:string,extra:Partial<DurablePage['values'][number]>={})=>({
    ...reviewValue(id,value),fieldId:id,node:{id,name:id,type:'string' as const},path:['records',0,id],...extra,
  }) as unknown as DurablePage['values'][number]
  const check=(field:string,judgments:{technique:'token'|'embedding';status:'ok'|'unavailable';label:0|1|null}[],supportLabels?:(0|1|null)[])=>({
    protocol:2 as const,
    judgments:judgments.map(j=>({path:['records',0,field],...j})),
    ...(supportLabels?{support:{protocol:1 as const,model:{},judgments:supportLabels.map(label=>({
      path:['records',0,field],
      status:(label===null?'unavailable':'ok') as 'ok'|'unavailable',
      label,
    }))}}:{}),
  })
  const values=[
    make('src_missing','Missing val'),
    make('src_inexact','Inexact val',{links:link('src_inexact',false)}),
    make('src_diff','Diff val',{modelValue:null,disagreement:[{path:[],alternatives:[{value:'A',segments:['p1_s0']},{value:'B',segments:['p1_s0']}]}]}),
    make('auto_unsupported','Auto val',{links:link('auto_unsupported'),check:check('auto_unsupported',[],[0])}),
    make('auto_disagree','Disagree val',{links:link('auto_disagree'),check:check('auto_disagree',[],[0,1])}),
    make('auto_token','Token val',{links:link('auto_token'),check:check('auto_token',[{technique:'token',status:'ok',label:0}])}),
    make('auto_embed','Embed val',{links:link('auto_embed'),check:check('auto_embed',[{technique:'embedding',status:'ok',label:0}])}),
    make('auto_nosignal','No signal val',{links:link('auto_nosignal'),check:check('auto_nosignal',[{technique:'token',status:'unavailable',label:null}])}),
    make('auto_partial','Partial val',{links:link('auto_partial'),check:check('auto_partial',[{technique:'token',status:'unavailable',label:null}],[1])}),
    make('ordinary_sample','Sample val',{links:link('ordinary_sample')}),
  ]
  vi.mocked(readDurable).mockResolvedValue({state:pausedState,page:{...reviewPage(),values,total:values.length}} as never)
  render(<Results attempt={article} document={null} currentSchema={null} onEvidence={()=>{}}/>)

  const checkFirst=await screen.findByRole('region',{name:'Check first'})
  const firstScope=within(checkFirst)

  // Solid-amber source-fact rows never carry a pill.
  for(const label of ['Missing val','Inexact val','src diff'] as const) {
    const btn=firstScope.getByRole('button',{name:new RegExp(label)})
    const wrapper=btn.closest('[data-result-key]')
    expect(wrapper).toHaveClass('border-l-stale','bg-stale-soft')
    expect(wrapper).not.toHaveClass('[border-left-style:dashed]')
    expect(btn.querySelector('.rounded-full')).toBeNull()
  }

  // Dashed-amber automatic-check rows carry their compact pill with stale or neutral tone.
  const expectedPills:[string,string,'stale'|'neutral'][]=[
    ['Auto val','auto-check','stale'],
    ['Disagree val','checks differ','stale'],
    ['Token val','uncertain reading','stale'],
    ['Embed val','unusual value','stale'],
    ['No signal val','no signal','neutral'],
    ['Partial val','checks unavailable','neutral'],
  ]
  for(const [val,pillText,tone] of expectedPills) {
    const btn=firstScope.getByRole('button',{name:new RegExp(val)})
    expect(btn.closest('[data-result-key]')).toHaveClass('border-l-stale','[border-left-style:dashed]')
    const pill=within(btn).getByText(pillText)
    expect(pill).toHaveClass('text-overline')
    if(tone==='stale') expect(pill).toHaveClass('bg-stale-soft','text-stale-ink')
    else expect(pill).toHaveClass('bg-surface-muted','text-ink-muted')
  }

  // Early sample in Check first has plain left edge and no "from the rest" pill, while keeping aria-label.
  const sampleBtn=firstScope.getByRole('button',{name:/Sample val.*From the rest of the document/})
  expect(sampleBtn.closest('[data-result-key]')).toHaveClass('border-l-transparent')
  expect(firstScope.queryByText('from the rest')).toBeNull()
  expect(firstScope.queryByText('From the rest of the document')).toBeNull()

  // Selecting a dashed-amber row hides its pill and displays the full sentence in its expansion.
  fireEvent.click(firstScope.getByRole('button',{name:/Token val/}))
  expect(firstScope.queryByText('uncertain reading')).toBeNull()
  expect(firstScope.getByText('Uncertain model reading.')).toBeVisible()

  // Switching to "Show in their place" removes all pills and dashed borders.
  fireEvent.click(screen.getByRole('button',{name:'Show in their place'}))
  expect(screen.queryByRole('region',{name:'Check first'})).toBeNull()
  for(const [,pillText] of expectedPills) expect(screen.queryByText(pillText)).toBeNull()
})

it('marks repeated provisional previews (>= 3 code points) across anchors without attaching occurrence navigation',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const baseBlock=document.content_stream.find(each=>'text' in each)!
  const baseAnchor=document.evidence_index.anchors.find(each=>each.kind==='text'&&each.block_id===baseBlock.block_id)!
  document.content_stream=[
    {...baseBlock,block_id:'b0',page_number:1,text:'Repeated title and 42'} as never,
    {...baseBlock,block_id:'b1',page_number:2,text:'Repeated title again'} as never,
  ]
  document.pages=[
    document.pages[0]!,
    {...document.pages[0]!,page_number:2,ordered_content:['b1']},
  ]
  document.evidence_index.anchors=[
    {...baseAnchor,anchor_id:'a_p1_s0',block_id:'b0'} as never,
    {...baseAnchor,anchor_id:'a_p2_s0',block_id:'b1',producer_observations:baseAnchor.producer_observations.map(o=>({...o,occurrence_id:'occ-2',page_number:2}))} as never,
  ]
  const values=[
    {id:'long',recordId:'first',fieldId:'title',path:['records',0,'title'],selectionId:'original',schemaRevisionId:'schema',
      node:{id:'title',name:'title',type:'string'},modelValue:'Repeated title',evidence:[],links:[],grounding:'provisional',processing:'saved',lineage:[],correction:null,historicalCorrection:null},
    {id:'short',recordId:'first',fieldId:'code',path:['records',0,'code'],selectionId:'original',schemaRevisionId:'schema',
      node:{id:'code',name:'code',type:'string'},modelValue:'42',evidence:[],links:[],grounding:'provisional',processing:'saved',lineage:[],correction:null,historicalCorrection:null},
  ]
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},values,total:2,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'RUNNING',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:values.map(v=>v.node)},resolved:{startPage:null}},pendingSelection:null,counts:{saved:2,inFlight:1},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)

  await waitFor(()=>expect(selection.snapshot().marks?.savedLinks).toHaveLength(2))
  expect(selection.snapshot().marks!.savedLinks.map(s=>[s.key,s.link.evidenceAnchorId])).toEqual([
    ['long','a_p1_s0'],
    ['long','a_p2_s0'],
  ])
  expect(selection.snapshot().marks?.describe.get('short')?.style).not.toBe('preview')

  // Opening the provisional value must not show [‹] n of N [›].
  fireEvent.click(screen.getByRole('button',{name:/Repeated title/}))
  expect(screen.queryByRole('group',{name:'Occurrences in the document'})).toBeNull()
})

it('cycles repeated saved occurrences in document order with wrapping, updates on sibling mark clicks, and keeps row chip constant',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const baseBlock=document.content_stream.find(each=>'text' in each)!
  const baseAnchor=document.evidence_index.anchors.find(each=>each.kind==='text'&&each.block_id===baseBlock.block_id)!
  document.content_stream=[
    {...baseBlock,block_id:'b_p1_s0',page_number:1,text:'Paris first'} as never,
    {...baseBlock,block_id:'b_p3_s0',page_number:3,text:'Paris third'} as never,
  ]
  document.pages=[
    {...document.pages[0]!,page_number:1,ordered_content:['b_p1_s0']},
    {...document.pages[0]!,page_number:3,ordered_content:['b_p3_s0']},
  ]
  document.evidence_index.anchors=[
    {...baseAnchor,anchor_id:'a_p1_s0',block_id:'b_p1_s0',producer_observations:baseAnchor.producer_observations.map(o=>({...o,occurrence_id:'occ-p1',page_number:1}))} as never,
    {...baseAnchor,anchor_id:'a_p3_s0',block_id:'b_p3_s0',producer_observations:baseAnchor.producer_observations.map(o=>({...o,occurrence_id:'occ-p3',page_number:3}))} as never,
  ]
  const link:EvidenceLink={
    resultPath:['records',0,'place'],evidenceAnchorId:'a_p1_s0',precision:'segment',verbatim:true,
    location:{textSpans:[{segment:'p1_s0',start:0,end:5}],alternatives:[[{segment:'p3_s0',start:0,end:5}]],raw:'Paris'},
  }
  const value={id:'place',recordId:'first',fieldId:'place',path:['records',0,'place'],selectionId:'original',schemaRevisionId:'schema',
    node:{id:'place',name:'place',type:'string'},modelValue:'Paris',evidence:[],links:[link],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null}
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[value.node]},resolved:{startPage:null}},pendingSelection:null,counts:{saved:1,inFlight:0},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel(), onEvidence=vi.fn()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={onEvidence} selection={selection}/>)

  const rowButton=await screen.findByRole('button',{name:/To check place Paris p\.1/})
  // Never shown on closed row.
  expect(screen.queryByRole('group',{name:'Occurrences in the document'})).toBeNull()

  fireEvent.click(rowButton)
  expect(onEvidence).toHaveBeenLastCalledWith('a_p1_s0',['occ-p1'],expect.objectContaining({evidenceAnchorId:'a_p1_s0'}))
  const nav=screen.getByRole('group',{name:'Occurrences in the document'})
  expect(within(nav).getByText('1 of 2')).toBeVisible()
  expect(selection.snapshot().marks?.currentOccurrence).toBe(0)

  // Next -> 2 of 2, scrolls to p.3 while keeping row chip p.1 constant.
  fireEvent.click(within(nav).getByRole('button',{name:'Next occurrence'}))
  expect(within(nav).getByText('2 of 2')).toBeVisible()
  expect(selection.snapshot().marks?.currentOccurrence).toBe(1)
  expect(onEvidence).toHaveBeenLastCalledWith('a_p3_s0',['occ-p3'],expect.objectContaining({evidenceAnchorId:'a_p3_s0'}))
  expect(screen.getByRole('button',{name:/To check place Paris p\.1/})).toBeVisible()

  // Next wraps 2 -> 1.
  fireEvent.click(within(nav).getByRole('button',{name:'Next occurrence'}))
  expect(within(nav).getByText('1 of 2')).toBeVisible()
  expect(onEvidence).toHaveBeenLastCalledWith('a_p1_s0',['occ-p1'],expect.objectContaining({evidenceAnchorId:'a_p1_s0'}))

  // Previous wraps 1 -> 2.
  fireEvent.click(within(nav).getByRole('button',{name:'Previous occurrence'}))
  expect(within(nav).getByText('2 of 2')).toBeVisible()

  // Clicking a sibling mark updates n of N without scrolling.
  onEvidence.mockClear()
  act(()=>{selection.select('place',false,'extraction',['place'],{occurrenceId:'occ-p1',anchorId:'a_p1_s0'})})
  await waitFor(()=>expect(within(nav).getByText('1 of 2')).toBeVisible())
  expect(onEvidence).not.toHaveBeenCalled()
})

it('cycles same-segment table-cell alternativeBoxes and resolves same-block PDF value mark clicks by textSpans',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const baseObs=document.evidence_index.anchors[0]!.producer_observations[0]!
  const primaryBox={x0:10,y0:10,x1:40,y1:20}
  const altBox={x0:10,y0:40,x1:40,y1:50}
  document.content_stream=[
    {kind:'table',block_id:'b_p1_s1',table_id:'t_p1_s1',page_number:1,parser:'kei-exp',bbox:{x0:5,y0:5,x1:150,y1:80},markdown_span:{start:0,end:22}} as never,
    {kind:'paragraph',block_id:'b_p1_s2',page_number:1,parser:'kei-exp',bbox:{x0:5,y0:90,x1:150,y1:120},markdown_span:{start:24,end:39},text:'Paris and Paris'} as never,
  ]
  document.tables=[{
    table_id:'t_p1_s1',rows:2,cols:2,
    spans:[{page_number:1,producer_table_ref:null,page_local_row_start:0,page_local_row_end:1,page_local_col_count:2}],
    parser_attribution:{content_parser:{parser:'kei-exp',version:null},structure_parser:{parser:'kei-exp',version:null},geometry_parser:null},
    continuation:'page_local',
    cells:[
      {cell_id:'r0_c0',row:0,column:0,text:'Paris',role:null,rowspan:1,colspan:1,bbox:{x0:8,y0:8,x1:50,y1:25},evidence_anchor_id:'a_p1_s1_r0_c0'},
      {cell_id:'r0_c1',row:0,column:1,text:'West',role:null,rowspan:1,colspan:1,bbox:{x0:60,y0:8,x1:110,y1:25},evidence_anchor_id:'a_p1_s1_r0_c1'},
      {cell_id:'r1_c0',row:1,column:0,text:'Paris',role:null,rowspan:1,colspan:1,bbox:{x0:8,y0:38,x1:50,y1:55},evidence_anchor_id:'a_p1_s1_r1_c0'},
      {cell_id:'r1_c1',row:1,column:1,text:'East',role:null,rowspan:1,colspan:1,bbox:{x0:60,y0:38,x1:110,y1:55},evidence_anchor_id:'a_p1_s1_r1_c1'},
    ],
  } as never]
  document.evidence_index.anchors=[
    {kind:'table_cell',anchor_id:'a_p1_s1_r0_c0',content_sha256:document.document.content_sha256,preprocess_id:document.preprocessing.preprocess_id,
      logical_table_id:'t_p1_s1',cell_id:'r0_c0',canonical_row:0,canonical_column:0,
      producer_observations:[{...baseObs,occurrence_id:'occ-r0',page_number:1,row_offset:0,column_offset:0,row_span:1,column_span:1,bbox:{x0:8,y0:8,x1:50,y1:25}}]} as never,
    {kind:'table_cell',anchor_id:'a_p1_s1_r1_c0',content_sha256:document.document.content_sha256,preprocess_id:document.preprocessing.preprocess_id,
      logical_table_id:'t_p1_s1',cell_id:'r1_c0',canonical_row:1,canonical_column:0,
      producer_observations:[{...baseObs,occurrence_id:'occ-r1',page_number:1,row_offset:1,column_offset:0,row_span:1,column_span:1,bbox:{x0:8,y0:38,x1:50,y1:55}}]} as never,
    {kind:'text',anchor_id:'a_p1_s2',content_sha256:document.document.content_sha256,preprocess_id:document.preprocessing.preprocess_id,
      block_id:'b_p1_s2',markdown_span:{start:24,end:39},
      producer_observations:[{...baseObs,occurrence_id:'occ-text',page_number:1,bbox:{x0:5,y0:90,x1:150,y1:120}}]} as never,
  ]
  const tableLink:EvidenceLink={
    resultPath:['records',0,'place'],evidenceAnchorId:'a_p1_s1_r0_c0',precision:'cell',verbatim:true,
    grounding:{linkedBy:'verification',support:'literal',precision:'cell',raw:'Paris',
      textSpans:[{segment:'p1_s1',start:0,end:5}],alternatives:[[{segment:'p1_s1',start:11,end:16,cell:'r1_c0'}]],itemSpans:null},
    valueBoxes:[primaryBox],
    alternativeBoxes:[{segment:'p1_s1',cell:'r1_c0',occurrence:1,spans:[{segment:'p1_s1',start:11,end:16}],boxes:[altBox]}],
  }
  const textLink:EvidenceLink={
    resultPath:['records',0,'city'],evidenceAnchorId:'a_p1_s2',precision:'segment',verbatim:true,
    location:{textSpans:[{segment:'p1_s2',start:0,end:5}],alternatives:[[{segment:'p1_s2',start:10,end:15}]],raw:'Paris'},
    valueBoxes:[primaryBox],
    alternativeBoxes:[{segment:'p1_s2',occurrence:1,spans:[{segment:'p1_s2',start:10,end:15}],boxes:[altBox]}],
  }
  const values=[
    {id:'place',recordId:'first',fieldId:'place',path:['records',0,'place'],selectionId:'original',schemaRevisionId:'schema',
      node:{id:'place',name:'place',type:'string'},modelValue:'Paris',evidence:[],links:[tableLink],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null},
    {id:'city',recordId:'first',fieldId:'city',path:['records',0,'city'],selectionId:'original',schemaRevisionId:'schema',
      node:{id:'city',name:'city',type:'string'},modelValue:'Paris',evidence:[],links:[textLink],grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null},
  ]
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},values,total:2,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:values.map(v=>v.node)},resolved:{startPage:null}},pendingSelection:null,counts:{saved:2,inFlight:0},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel(), onEvidence=vi.fn()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={onEvidence} selection={selection}/>)

  await waitFor(()=>expect(selection.snapshot().marks?.savedLinks.some(s=>s.link.evidenceAnchorId==='a_p1_s1_r1_c0')).toBe(true))
  const siblingLink=selection.snapshot().marks!.savedLinks.find(s=>s.link.evidenceAnchorId==='a_p1_s1_r1_c0')!
  expect(siblingLink.link.valueBoxes).toEqual([altBox])

  fireEvent.click(await screen.findByRole('button',{name:/To check place Paris/}))
  const nav=screen.getByRole('group',{name:'Occurrences in the document'})
  expect(within(nav).getByText('1 of 2')).toBeVisible()
  fireEvent.click(within(nav).getByRole('button',{name:'Next occurrence'}))
  expect(within(nav).getByText('2 of 2')).toBeVisible()
  expect(onEvidence).toHaveBeenLastCalledWith('a_p1_s1_r1_c0',['occ-r1'],expect.objectContaining({evidenceAnchorId:'a_p1_s1_r1_c0'}))

  // Clicking the 2nd value mark inside the same block selects 2 of 2 by textSpans.
  onEvidence.mockClear()
  act(()=>{selection.select('city',false,'extraction',['city'],{occurrenceId:'occ-text',anchorId:'a_p1_s2',textSpans:JSON.stringify(['p1_s2:10:15'])})})
  await waitFor(()=>expect(within(screen.getByRole('group',{name:'Occurrences in the document'})).getByText('2 of 2')).toBeVisible())
  expect(onEvidence).not.toHaveBeenCalled()
})

it('selects part and occurrence atomically when clicking an occurrence of a different part of a composite value',async()=>{
  const document=decodeParsedDocument(rawDocument)
  const baseBlock=document.content_stream.find(each=>'text' in each)!
  const baseAnchor=document.evidence_index.anchors.find(each=>each.kind==='text'&&each.block_id===baseBlock.block_id)!
  document.content_stream=[
    {...baseBlock,block_id:'b_p1_s0',page_number:1,text:'Alpha here'} as never,
    {...baseBlock,block_id:'b_p1_s1',page_number:1,text:'Beta one'} as never,
    {...baseBlock,block_id:'b_p2_s0',page_number:2,text:'Beta two'} as never,
  ]
  document.pages=[
    {...document.pages[0]!,page_number:1,ordered_content:['b_p1_s0','b_p1_s1']},
    {...document.pages[0]!,page_number:2,ordered_content:['b_p2_s0']},
  ]
  document.evidence_index.anchors=[
    {...baseAnchor,anchor_id:'a_p1_s0',block_id:'b_p1_s0',producer_observations:baseAnchor.producer_observations.map(o=>({...o,occurrence_id:'occ-a1',page_number:1}))} as never,
    {...baseAnchor,anchor_id:'a_p1_s1',block_id:'b_p1_s1',producer_observations:baseAnchor.producer_observations.map(o=>({...o,occurrence_id:'occ-b1',page_number:1}))} as never,
    {...baseAnchor,anchor_id:'a_p2_s0',block_id:'b_p2_s0',producer_observations:baseAnchor.producer_observations.map(o=>({...o,occurrence_id:'occ-b2',page_number:2}))} as never,
  ]
  const node={id:'pair',name:'pair',type:'object',children:[
    {id:'partA',name:'partA',type:'string'},
    {id:'partB',name:'partB',type:'string'},
  ]}
  const value={
    id:'pair',recordId:'first',fieldId:'pair',path:['records',0,'pair'],selectionId:'original',schemaRevisionId:'schema',
    node,modelValue:{partA:'Alpha',partB:'Beta'},evidence:[],
    links:[
      {resultPath:['records',0,'pair','partA'],evidenceAnchorId:'a_p1_s0',precision:'segment',verbatim:true,
        location:{textSpans:[{segment:'p1_s0',start:0,end:5}],raw:'Alpha'}},
      {resultPath:['records',0,'pair','partB'],evidenceAnchorId:'a_p1_s1',precision:'segment',verbatim:true,
        location:{textSpans:[{segment:'p1_s1',start:0,end:4}],alternatives:[[{segment:'p2_s0',start:0,end:4}]],raw:'Beta'}},
    ],
    grounding:'grounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null,
  }
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},values:[value],total:1,next:null,coverage:{}} as unknown as DurablePage
  const state={extractionId:'extraction',projectId:'project',status:'COMPLETED',controlVersion:0,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'original',ordinal:1,schemaTree:{schemaNodes:[node]},resolved:{startPage:null}},pendingSelection:null,counts:{saved:1,inFlight:0},records:null,reading:[]}
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const selection=createSelectionChannel()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={document} currentSchema={null} onEvidence={()=>{}} selection={selection}/>)

  await screen.findByRole('button',{name:/To check pair/})
  const partAKey=`pair#${JSON.stringify(['records',0,'pair','partA'])}`
  const partBKey=`pair#${JSON.stringify(['records',0,'pair','partB'])}`

  // Start with partA selected, then click occurrence 2 of partB directly from its mark.
  act(()=>{selection.select(partAKey,false,'extraction',[partAKey],{occurrenceId:'occ-a1',anchorId:'a_p1_s0'})})
  await waitFor(()=>expect(selection.snapshot().marks?.selected).toBe(partAKey))

  act(()=>{selection.select(partBKey,false,'extraction',[partBKey],{occurrenceId:'occ-b2',anchorId:'a_p2_s0',textSpans:JSON.stringify(['p2_s0:0:4'])})})
  await waitFor(()=>expect(selection.snapshot().marks?.selected).toBe(partBKey))
  expect(within(screen.getByRole('group',{name:'Occurrences in the document'})).getByText('2 of 2')).toBeVisible()
  expect(selection.snapshot().marks?.currentOccurrence).toBe(1)
})

it('preserves a confirmed producer difference when another extra revision fails with HTTP 503 (R8-1)',async()=>{
  const revR1={schemaRevisionId:'r8-1-r1',extractionSchemaId:'schema-main',name:'Main',revisionNumber:1,recordScope:'records' as const}
  const revR2={schemaRevisionId:'r8-1-r2',extractionSchemaId:'schema-main',name:'Main',revisionNumber:2,recordScope:'records' as const}
  const revR3={schemaRevisionId:'r8-1-r3',extractionSchemaId:'schema-main',name:'Main',revisionNumber:3,recordScope:'records' as const}
  const current={
    schemaRevisionId:'r8-1-r4',
    extractionSchemaId:'schema-main',
    revisionNumber:4,
    recordScope:'records' as const,
    definition:{recordDescription:'Records.',schemaNodes:[{id:'f-1',name:'pub_year',type:'string' as const}]},
  }
  const makeVal=(id:string,revId:string,name:string,val:string)=>({
    id,recordId:'rec-1',fieldId:'f-1',path:['records',0,name],selectionId:`sel-${revId}`,schemaRevisionId:revId,
    node:{id:'f-1',name,type:'string'},modelValue:val,evidence:[],links:[],grounding:'ungrounded',processing:'saved',
    lineage:[],correction:null,historicalCorrection:null,
  })
  const page={
    extractionId:'ext-r8-1',snapshotVersion:1,feedbackVersion:0,
    reviewCounts:{required:3,toCheck:3,approved:0,edited:0,rejected:0},
    values:[
      makeVal('v1','r8-1-r1','pub_year','1901'),
      makeVal('v2','r8-1-r2','year','1902'),
      makeVal('v3','r8-1-r3','pub_year','1903'),
    ],
    total:3,next:null,coverage:{},schemaRevisions:[revR1,revR2,revR3],schemaRevisionId:'r8-1-r3',
  } as unknown as DurablePage
  const state={
    extractionId:'ext-r8-1',projectId:'proj-r8-1',status:'COMPLETED',controlVersion:1,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'sel-r3',ordinal:3,schemaRevisionId:'r8-1-r3'},schemaRevisions:[revR1,revR2,revR3],
    pendingSelection:null,counts:{saved:3,inFlight:0},
  }
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const getSchemaRevision=vi.fn(async (_proj:string,_schema:string,revId:string)=>{
    if(revId==='r8-1-r1'){
      return {schemaRevisionId:'r8-1-r1',extractionSchemaId:'schema-main',revisionNumber:1,name:'Main',recordDescription:'Records.',recordScope:'records' as const,schemaNodes:[{id:'f-1',name:'pub_year',type:'string' as const}]}
    }
    if(revId==='r8-1-r2'){
      return {schemaRevisionId:'r8-1-r2',extractionSchemaId:'schema-main',revisionNumber:2,name:'Main',recordDescription:'Records.',recordScope:'records' as const,schemaNodes:[{id:'f-1',name:'year',type:'string' as const}]}
    }
    throw new ApiRequestError('Service Unavailable',503,'unavailable')
  })
  const onCompare=vi.fn()
  const api={...getDefaultDurableApi(),getSchemaRevision:getSchemaRevision as never}
  render(
    <DurableApiContext.Provider value={api}>
      <Results
        attempt={{extractionId:'ext-r8-1',strategy:'CATALOG'} as ExtractionAttempt}
        document={null}
        currentSchema={current}
        projectContextId="proj-r8-1"
        extractionSchemaId="schema-main"
        onCompare={onCompare}
        onEvidence={()=>{}}
      />
    </DurableApiContext.Provider>,
  )
  // Despite R3 failing with 503, R2's confirmed difference is preserved and rendered.
  expect(await screen.findByText(/Since revision 2:/)).toBeVisible()
  expect(screen.getByText('year → pub_year')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Compare template changes'}))
  expect(onCompare).toHaveBeenCalledWith({
    mode:'template',
    fromRevisionId:'r8-1-r2',
    toRevisionId:'r8-1-r4',
    fromSchemaId:'schema-main',
    toSchemaId:'schema-main',
  })
})

it('opens cross-schema template comparison from Results notice with both family IDs (R8-2)',async()=>{
  const foreignRev={schemaRevisionId:'r8-2-foreign',extractionSchemaId:'schema-foreign',name:'Foreign',revisionNumber:2,recordScope:'records' as const}
  const current={
    schemaRevisionId:'r8-2-current',
    extractionSchemaId:'schema-current',
    revisionNumber:5,
    recordScope:'records' as const,
    definition:{recordDescription:'Records.',schemaNodes:[{id:'f-1',name:'pub_year',type:'string' as const}]},
  }
  const value={
    id:'v-foreign',recordId:'rec-1',fieldId:'f-1',path:['records',0,'year'],selectionId:'sel-foreign',schemaRevisionId:'r8-2-foreign',
    node:{id:'f-1',name:'year',type:'string'},modelValue:'1902',evidence:[],links:[],grounding:'ungrounded',processing:'saved',
    lineage:[],correction:null,historicalCorrection:null,
  }
  const page={
    extractionId:'ext-r8-2',snapshotVersion:1,feedbackVersion:0,
    reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
    values:[value],total:1,next:null,coverage:{},schemaRevisions:[foreignRev],schemaRevisionId:'r8-2-foreign',
  } as unknown as DurablePage
  const state={
    extractionId:'ext-r8-2',projectId:'proj-r8-2',status:'COMPLETED',controlVersion:1,snapshotVersion:1,feedbackVersion:0,
    selection:{id:'sel-foreign',ordinal:1,schemaRevisionId:'r8-2-foreign'},schemaRevisions:[foreignRev],
    pendingSelection:null,counts:{saved:1,inFlight:0},
  }
  vi.mocked(readDurable).mockResolvedValue({state,page} as never)
  const getSchemaRevision=vi.fn(async (_proj:string,schemaId:string,revId:string)=>{
    if(revId==='r8-2-foreign'&&schemaId==='schema-foreign'){
      return {
        schemaRevisionId:revId,
        extractionSchemaId:schemaId,
        revisionNumber:2,
        name:'Foreign',
        recordDescription:'Records.',
        recordScope:'records' as const,
        schemaNodes:[{id:'f-1',name:'year',type:'string' as const}],
      }
    }
    throw new Error(`Unexpected schema revision fetch: ${schemaId}/${revId}`)
  })
  const onCompare=vi.fn()
  const api={...getDefaultDurableApi(),getSchemaRevision:getSchemaRevision as never}
  render(
    <DurableApiContext.Provider value={api}>
      <Results
        attempt={{extractionId:'ext-r8-2',strategy:'CATALOG'} as ExtractionAttempt}
        document={null}
        currentSchema={current}
        projectContextId="proj-r8-2"
        extractionSchemaId="schema-current"
        onCompare={onCompare}
        onEvidence={()=>{}}
      />
    </DurableApiContext.Provider>,
  )
  expect(await screen.findByText('year → pub_year')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Compare template changes'}))
  expect(onCompare).toHaveBeenCalledWith({
    mode:'template',
    fromRevisionId:'r8-2-foreign',
    toRevisionId:'r8-2-current',
    fromSchemaId:'schema-foreign',
    toSchemaId:'schema-current',
  })
})

it('waits until the requested pinned historical cut mounts before consuming a cut-bound selection (R32-4)',async()=>{
  const selection=createSelectionChannel()
  const makeCutPage=(snapshotVersion:number,text:string)=>({
    extractionId:'ext-r32-4',
    snapshotVersion,
    feedbackVersion:0,
    reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
    values:[{
      id:'v-r32-4',
      recordId:'rec-1',
      fieldId:'f-title',
      path:['document','title'],
      selectionId:'sel-1',
      schemaRevisionId:'rev-1',
      node:{id:'f-title',name:'title',type:'string'},
      modelValue:text,
      evidence:[],
      links:[],
      grounding:'ungrounded',
      processing:'saved',
      lineage:[],
      correction:null,
      historicalCorrection:null,
    }],
    total:1,
    next:null,
    coverage:{},
    schemaRevisions:[],
    schemaRevisionId:'rev-1',
  }) as unknown as DurablePage
  const livePage=makeCutPage(5,'Live Title')
  const historicalPage=makeCutPage(2,'Historical Title')
  const state={
    extractionId:'ext-r32-4',
    projectId:'proj-r32-4',
    status:'COMPLETED',
    controlVersion:1,
    snapshotVersion:5,
    feedbackVersion:0,
    selection:{id:'sel-1',ordinal:1,schemaRevisionId:'rev-1'},
    schemaRevisions:[],
    pendingSelection:null,
    counts:{saved:1,inFlight:0},
  }
  vi.mocked(readDurable).mockResolvedValue({state,page:livePage} as never)
  vi.mocked(readValues).mockResolvedValue(historicalPage)

  // Post a cut-bound selection targeting pinned snapshot 2 while Results is still mounted on live snapshot 5.
  selection.select('v-r32-4',true,'ext-r32-4',undefined,{cut:{snapshotVersion:2,feedbackVersion:0}})
  const liveView=render(
    <Results
      attempt={{extractionId:'ext-r32-4',strategy:'ARTICLE'} as ExtractionAttempt}
      document={null}
      currentSchema={null}
      selection={selection}
      onEvidence={()=>{}}
    />,
  )
  expect(await screen.findByText('Live Title')).toBeVisible()
  // Live mount MUST NOT consume the pinned-cut selection request.
  expect(selection.snapshot().request?.key).toBe('v-r32-4')
  liveView.unmount()

  // Once the reopen settles and Results mounts with `initialCut={s2, f0}`, the selection is consumed on that cut.
  render(
    <Results
      attempt={{extractionId:'ext-r32-4',strategy:'ARTICLE'} as ExtractionAttempt}
      initialCut={{snapshotVersion:2,feedbackVersion:0}}
      document={null}
      currentSchema={null}
      selection={selection}
      onEvidence={()=>{}}
    />,
  )
  expect(await screen.findByText('Historical Title')).toBeVisible()
  await waitFor(()=>expect(selection.snapshot().request).toBeNull())
})

it('defers consuming a live selection while the cached live page is behind state head or minCut (R33-4)',async()=>{
  const selection=createSelectionChannel()
  const titleVal={
    id:'v-title',recordId:'rec-1',fieldId:'f-title',path:['document','title'],selectionId:'sel-1',schemaRevisionId:'rev-1',
    node:{id:'f-title',name:'title',type:'string'},modelValue:'Catalogo',evidence:[],links:[],grounding:'ungrounded',
    processing:'saved',lineage:[],correction:null,historicalCorrection:null,
  }
  const yearVal={
    id:'v-year',recordId:'rec-1',fieldId:'f-year',path:['document','year'],selectionId:'sel-1',schemaRevisionId:'rev-1',
    node:{id:'f-year',name:'year',type:'string'},modelValue:'1901',evidence:[],links:[],grounding:'ungrounded',
    processing:'saved',lineage:[],correction:null,historicalCorrection:null,
  }
  const pageSnap2={
    extractionId:'ext-r33-4',snapshotVersion:2,feedbackVersion:0,
    reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
    values:[titleVal],total:1,next:null,coverage:{},schemaRevisions:[],schemaRevisionId:'rev-1',
  } as unknown as DurablePage
  const pageSnap3={
    extractionId:'ext-r33-4',snapshotVersion:3,feedbackVersion:0,
    reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},
    values:[titleVal,yearVal],total:2,next:null,coverage:{},schemaRevisions:[],schemaRevisionId:'rev-1',
  } as unknown as DurablePage
  const stateSnap3={
    extractionId:'ext-r33-4',projectId:'proj-r33-4',status:'COMPLETED',controlVersion:1,snapshotVersion:3,feedbackVersion:0,
    selection:{id:'sel-1',ordinal:1,schemaRevisionId:'rev-1'},schemaRevisions:[],pendingSelection:null,counts:{saved:2,inFlight:0},
  }
  let currentReading={state:stateSnap3,latestPage:pageSnap2,connection:'connected' as const,error:null,pageError:null}
  const listeners=new Set<()=>void>()
  const refreshGate=Promise.withResolvers<void>()
  const reader={
    extractionId:'ext-r33-4',
    subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener)}},
    snapshot:()=>currentReading,
    wantPages:()=>()=>{},
    dispose:()=>{},
    refresh:vi.fn(async()=>{
      await refreshGate.promise
      currentReading={...currentReading,latestPage:pageSnap3}
      for(const l of listeners)l()
    }),
  } as unknown as DurableReader
  const readValue=vi.fn(async()=>({values:[],snapshotVersion:2,feedbackVersion:0}))
  const api={...getDefaultDurableApi(),readValue:readValue as never}

  // Request live selection of `v-year` (introduced in snapshot 3) while reader still holds stale snapshot 2.
  selection.select('v-year',true,'ext-r33-4',undefined,{cut:null,minCut:{snapshotVersion:3,feedbackVersion:0}})
  render(
    <DurableApiContext.Provider value={api}>
      <Results
        attempt={{extractionId:'ext-r33-4',strategy:'ARTICLE'} as ExtractionAttempt}
        reader={reader}
        document={null}
        currentSchema={null}
        selection={selection}
        onEvidence={()=>{}}
      />
    </DurableApiContext.Provider>,
  )
  // While snapshot 2 is still displayed and refresh is pending, selection MUST remain pending (no stale readValue).
  expect(await screen.findByText('Catalogo')).toBeVisible()
  expect(selection.snapshot().request?.key).toBe('v-year')
  expect(readValue).not.toHaveBeenCalled()
  // Once snapshot 3 arrives, selection is consumed cleanly on snapshot 3 and opens `v-year`.
  await act(async()=>{refreshGate.resolve()})
  await waitFor(()=>expect(selection.snapshot().request).toBeNull())
  expect(readValue).not.toHaveBeenCalled()
  expect(screen.queryByText(/That value is not saved in this snapshot/)).toBeNull()
  expect(await screen.findByText('1901')).toBeVisible()
  expect(selection.snapshot().marks?.selected).toBe('v-year')
})

it('cancels a deferred Compare selection when the researcher manually opens another value and edits a draft (R36-2)',async()=>{
  const selection=createSelectionChannel()
  const titleVal={
    id:'v-title',recordId:'rec-1',fieldId:'f-title',path:['document','title'],selectionId:'sel-1',schemaRevisionId:'rev-1',
    node:{id:'f-title',name:'title',type:'string'},modelValue:'Catalogo',evidence:[],links:[],grounding:'ungrounded',
    processing:'saved',lineage:[],correction:null,historicalCorrection:null,
  }
  const yearVal={
    id:'v-year',recordId:'rec-1',fieldId:'f-year',path:['document','year'],selectionId:'sel-1',schemaRevisionId:'rev-1',
    node:{id:'f-year',name:'year',type:'string'},modelValue:'1901',evidence:[],links:[],grounding:'ungrounded',
    processing:'saved',lineage:[],correction:null,historicalCorrection:null,
  }
  const pageSnap2={
    extractionId:'ext-r36-2',snapshotVersion:2,feedbackVersion:0,
    reviewCounts:{required:1,toCheck:1,approved:0,edited:0,rejected:0},
    values:[titleVal],total:1,next:null,coverage:{},schemaRevisions:[],schemaRevisionId:'rev-1',
  } as unknown as DurablePage
  const pageSnap3={
    extractionId:'ext-r36-2',snapshotVersion:3,feedbackVersion:0,
    reviewCounts:{required:2,toCheck:2,approved:0,edited:0,rejected:0},
    values:[titleVal,yearVal],total:2,next:null,coverage:{},schemaRevisions:[],schemaRevisionId:'rev-1',
  } as unknown as DurablePage
  const stateSnap3={
    extractionId:'ext-r36-2',projectId:'proj-r36-2',status:'COMPLETED',controlVersion:1,snapshotVersion:3,feedbackVersion:0,
    selection:{id:'sel-1',ordinal:1,schemaRevisionId:'rev-1'},schemaRevisions:[],pendingSelection:null,counts:{saved:2,inFlight:0},
  }
  let currentReading={state:stateSnap3,latestPage:pageSnap2,connection:'connected' as const,error:null,pageError:null}
  const listeners=new Set<()=>void>()
  const refreshGate=Promise.withResolvers<void>()
  const reader={
    extractionId:'ext-r36-2',
    subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener)}},
    snapshot:()=>currentReading,
    wantPages:()=>()=>{},
    dispose:()=>{},
    refresh:vi.fn(async()=>{
      await refreshGate.promise
      currentReading={...currentReading,latestPage:pageSnap3}
      for(const l of listeners)l()
    }),
  } as unknown as DurableReader

  // 1. Compare posts a live selection for `v-year` requiring snapshot 3 while snapshot 2 is shown.
  selection.select('v-year',true,'ext-r36-2',undefined,{cut:null,minCut:{snapshotVersion:3,feedbackVersion:0}})
  render(
    <Results
      attempt={{extractionId:'ext-r36-2',strategy:'ARTICLE'} as ExtractionAttempt}
      reader={reader}
      document={null}
      currentSchema={null}
      selection={selection}
      onEvidence={()=>{}}
    />,
  )
  // 2. While snapshot 3 refresh is still pending, researcher manually opens `v-title` and starts editing a draft.
  fireEvent.click(await screen.findByRole('button',{name:/To check title/}))
  expect(selection.snapshot().request).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Edit'}))
  const input=screen.getByRole('textbox')
  fireEvent.change(input,{target:{value:'My draft'}})
  // 3. Snapshot 3 arrives: `v-title` and its unsaved draft MUST stay open (never overwritten by stale `v-year`).
  await act(async()=>{refreshGate.resolve()})
  await screen.findByText('1901')
  expect(selection.snapshot().marks?.selected).toBe('v-title')
  expect(screen.getByRole('textbox')).toHaveValue('My draft')
})

it('preserves the template changed marker across surviving selection ordinals when an abandoned draft ordinal was deleted (R24-10)',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'third',ordinal:3},pendingSelection:null,counts:{saved:0,inFlight:0}},page} as never)
  const history={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      // Ordinal 2 (abandoned draft referencing deleted template B) was removed; surviving ordinals are 1 and 3.
      {id:'third',ordinal:3,schemaRevisionId:'schema-c-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[],
    snapshots:[],finalizations:[],captures:[],
  }
  vi.mocked(readDurableHistorySummary).mockResolvedValue(history as never)
  vi.mocked(readDurableHistory).mockResolvedValue(history as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={historySlot()} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  expect(await screen.findByText(/Changed inputs \(version 3\)/)).toBeVisible()
  expect(screen.getByText(/model not recorded yet · template changed/)).toBeVisible()
})

it('reloads History and drops deleted abandoned draft selections and stale template-changed markers when reopened (R25-8)',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'third',ordinal:3},pendingSelection:null,counts:{saved:0,inFlight:0}},page} as never)
  const beforeDelete={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'second',ordinal:2,schemaRevisionId:'schema-b-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'third',ordinal:3,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[],
    snapshots:[],finalizations:[],captures:[],
  }
  const afterDelete={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'third',ordinal:3,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[],
    snapshots:[],finalizations:[],captures:[],
  }
  vi.mocked(readDurableHistorySummary)
    .mockResolvedValueOnce(beforeDelete as never)
    .mockResolvedValueOnce(afterDelete as never)
  vi.mocked(readDurableHistory)
    .mockResolvedValueOnce(beforeDelete as never)
    .mockResolvedValueOnce(afterDelete as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  const slot=historySlot()
  const {rerender}=render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  expect(await screen.findByText(/Changed inputs \(version 2\)/)).toBeVisible()
  expect(screen.getByText(/Changed inputs \(version 3\)/).parentElement).toHaveTextContent(/template changed/)

  // Leave History, delete abandoned template B in another tab, then reopen History on the same mounted component.
  rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown={false}/>)
  rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown/>)

  await waitFor(()=>expect(screen.queryByText(/Changed inputs \(version 2\)/)).not.toBeInTheDocument())
  expect(screen.getByText(/Changed inputs \(version 3\)/).parentElement).not.toHaveTextContent(/template changed/)
  expect(readDurableHistorySummary).toHaveBeenCalledTimes(2)
})

it('does not reload collapsed audit details on reopen (R26-8) and clears stale selections when refresh fails (R26-9)',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'third',ordinal:3},pendingSelection:null,counts:{saved:0,inFlight:0}},page} as never)
  const initialSummary={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'second',ordinal:2,schemaRevisionId:'schema-b-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'third',ordinal:3,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[],
    snapshots:[],finalizations:[],captures:[],
  }
  vi.mocked(readDurableHistorySummary)
    .mockResolvedValueOnce(initialSummary as never)
    .mockResolvedValueOnce(initialSummary as never)
    .mockRejectedValueOnce(new Error('503 temporary history outage'))
  vi.mocked(readDurableHistory).mockResolvedValue(initialSummary as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  const slot=historySlot()
  const {rerender}=render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown/>)
  openDetails(await screen.findByText('This extraction'))
  // R26-8: Open Technical details once, then collapse it before leaving History.
  const auditDetails=openDetails(await screen.findByText('Technical details (for audit)'))
  await waitFor(()=>expect(readDurableHistory).toHaveBeenCalledTimes(1))
  auditDetails.open=false
  fireEvent(auditDetails,new Event('toggle'))

  rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown={false}/>)
  rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown/>)
  await waitFor(()=>expect(readDurableHistorySummary).toHaveBeenCalledTimes(2))
  // Collapsed audit disclosure MUST NOT download full history again on reopen!
  expect(readDurableHistory).toHaveBeenCalledTimes(1)

  // R26-9: Leave History and reopen when readHistorySummary fails -> stale deleted version 2 MUST NOT stay visible beside the error.
  rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown={false}/>)
  rerender(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown/>)
  expect(await screen.findByRole('alert')).toHaveTextContent(/503 temporary history outage/i)
  expect(screen.queryByText(/Changed inputs \(version 2\)/)).not.toBeInTheDocument()
  expect(screen.queryByText(/template changed/i)).not.toBeInTheDocument()
})

it('refreshes visible History on window focus after an abandoned schema is deleted in another tab (R27-6)',async()=>{
  const page={snapshotVersion:1,feedbackVersion:0,reviewCounts:{required:0,toCheck:0,approved:0,edited:0,rejected:0},values:[],total:0,next:null,coverage:{}} as unknown as DurablePage
  vi.mocked(readDurable).mockResolvedValue({state:{projectId:'project',status:'PAUSED',controlVersion:1,snapshotVersion:1,
    selection:{id:'third',ordinal:3},pendingSelection:null,counts:{saved:0,inFlight:0}},page} as never)
  const beforeDelete={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'second',ordinal:2,schemaRevisionId:'schema-b-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'third',ordinal:3,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[],
    snapshots:[],finalizations:[],captures:[],
  }
  const afterDelete={
    selections:[
      {id:'first',ordinal:1,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
      {id:'third',ordinal:3,schemaRevisionId:'schema-a-rev-1',schemaTree:{},method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},
    ],
    effective:[],
    snapshots:[],finalizations:[],captures:[],
  }
  vi.mocked(readDurableHistorySummary)
    .mockResolvedValueOnce(beforeDelete as never)
    .mockResolvedValueOnce(afterDelete as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  const slot=historySlot()
  render(<Results attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} document={null} currentSchema={null} onEvidence={()=>{}} historySlot={slot} historyShown projectContextId="project"/>)
  openDetails(await screen.findByText('This extraction'))
  expect(await screen.findByText(/Changed inputs \(version 2\)/)).toBeVisible()
  expect(screen.getByText(/Changed inputs \(version 3\)/).parentElement).toHaveTextContent(/template changed/)

  // Return to this browser tab (window focus) without switching rail panels -> History refreshes cleanly!
  fireEvent(window,new Event('focus'))
  await waitFor(()=>expect(screen.queryByText(/Changed inputs \(version 2\)/)).not.toBeInTheDocument())
  expect(screen.getByText(/Changed inputs \(version 3\)/).parentElement).not.toHaveTextContent(/template changed/)
  expect(readDurableHistorySummary).toHaveBeenCalledTimes(2)
})
