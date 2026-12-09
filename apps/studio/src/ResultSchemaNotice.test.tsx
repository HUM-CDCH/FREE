// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {cleanup,fireEvent,render,screen} from '@testing-library/react'
import {afterEach,expect,it,vi} from 'vitest'
import type {DurablePage,DurableRead,ResultSchemaRevision} from 'extraction/durable-types'
import {diffSchemaRevisions} from '../shared/schemaChanges'
import {ResultSchemaNotice} from './ResultSchemaNotice'
import type {CurrentResultSchema} from './resultSchema'

afterEach(cleanup)
const old:ResultSchemaRevision={schemaRevisionId:'old',extractionSchemaId:'family',name:'Research',revisionNumber:9,recordScope:'records'}
const current:ResultSchemaRevision={...old,schemaRevisionId:'current',revisionNumber:14}
function shown({ids=['old'],revisionId='old',status='COMPLETED',readOnly=false,controlled=true,
  revisions=[old,current],head='old',pending=false}: {
  ids?:string[];revisionId?:string;status?:DurableRead['status'];readOnly?:boolean;controlled?:boolean;
  revisions?:ResultSchemaRevision[];head?:string;pending?:boolean
}={}) {
  const page={snapshotVersion:1,schemaRevisionId:revisionId,schemaRevisions:revisions,values:ids.map(schemaRevisionId=>({schemaRevisionId}))} as DurablePage
  const state={status,strategy:'CATALOG',selection:{id:'selection',schemaRevisionId:head},schemaRevisions:revisions,
    pendingSelection:pending?{id:'pending',schemaRevisionId:'current'}:null} as DurableRead
  return <ResultSchemaNotice page={page} state={state} current={current} controlled={controlled} readOnly={readOnly}/>
}

it('leaves a matching producing revision to the status line',()=>{
  const {container}=render(shown({ids:['current'],head:'current'}))
  expect(container).toBeEmptyDOMElement()
})
it('keeps an empty historical snapshot tied to its own selection',()=>{
  render(shown({ids:[],head:'current'}))
  expect(screen.getByText('These results use template revision 9 (many records).')).toBeVisible()
})
it('names all revisions in mixed values after adopting newer inputs',()=>{
  render(shown({ids:['old','current','old'],head:'current',status:'PAUSED'}))
  expect(screen.getByText('These results contain values from multiple template revisions: template revision 9 (many records), template revision 14 (many records).')).toBeVisible()
  expect(screen.queryByText(/Resume continues/)).not.toBeInTheDocument()
})
it.each(['FAILED','PAUSED'] as const)('explains what %s continues and how inputs can change',status=>{
  render(shown({status}))
  expect(screen.getByText(new RegExp(`${status==='FAILED'?'Retry':'Resume'} continues this extraction with template revision 9`))).toBeVisible()
  expect(screen.getByText(/Use Change inputs/)).toBeVisible()
})
it('keeps pending inputs separate from the values already produced',()=>{
  render(shown({pending:true,status:'PAUSED'}))
  expect(screen.getByText('These results use template revision 9 (many records).')).toBeVisible()
  expect(screen.getByText('Pending inputs use template revision 14 (many records).')).toBeVisible()
  expect(screen.getByText('Apply or discard the pending inputs before resuming.')).toBeVisible()
  expect(screen.queryByText(/Resume continues/)).not.toBeInTheDocument()
})
it.each([{readOnly:true},{controlled:false}])('provides no lifecycle instructions for a historical or uncontrolled view: %j',options=>{
  render(shown({...options,status:'FAILED'}))
  expect(screen.getByText('These results use template revision 9 (many records).')).toBeVisible()
  expect(screen.queryByText(/Retry continues/)).not.toBeInTheDocument()
})
it('does not invent a producing revision when metadata is unavailable',()=>{
  render(shown({revisions:[current]}))
  expect(screen.getByText('The producing template revision could not be read.')).toBeVisible()
  expect(screen.queryByText(/results use template revision 14/)).not.toBeInTheDocument()
})
it('does not recommend adopting an unknown current scope',()=>{
  const page={schemaRevisionId:'old',schemaRevisions:[old],values:[{schemaRevisionId:'old'}]} as DurablePage
  const state={status:'PAUSED',strategy:'CATALOG',selection:{schemaRevisionId:'old'},schemaRevisions:[old],pendingSelection:null} as DurableRead
  render(<ResultSchemaNotice page={page} state={state} current={{schemaRevisionId:'unknown',revisionNumber:14,recordScope:null}} controlled readOnly={false}/>)
  expect(screen.getByText(/Choose whether each document holds one record or many in Template/)).toBeVisible()
  expect(screen.queryByText(/Use Change inputs/)).not.toBeInTheDocument()
})
it('updates the comparison only when the acknowledged current revision changes',()=>{
  const page={schemaRevisionId:'old',schemaRevisions:[old,current],values:[{schemaRevisionId:'old'}]} as DurablePage
  const state={status:'COMPLETED',selection:{schemaRevisionId:'old'}} as DurableRead
  const props={page,state,controlled:true,readOnly:false}
  const view=render(<ResultSchemaNotice {...props} current={old}/>)
  expect(screen.queryByText(/The current template/)).not.toBeInTheDocument()
  view.rerender(<ResultSchemaNotice {...props} current={current satisfies CurrentResultSchema}/>)
  expect(screen.getByText('The current template is revision 14 (many records).')).toBeVisible()
  expect(page.values[0].schemaRevisionId).toBe('old')
})

it('treats a revision with an identical definition as matching without stale warning',()=>{
  const page={snapshotVersion:1,schemaRevisionId:'old',schemaRevisions:[old,current],values:[{schemaRevisionId:'old'}]} as DurablePage
  const state={status:'COMPLETED',strategy:'CATALOG',selection:{schemaRevisionId:'old'},schemaRevisions:[old,current]} as DurableRead
  const {container}=render(<ResultSchemaNotice page={page} state={state} current={current} controlled readOnly={false} sameDefinition/>)
  expect(screen.getByText('Made with template revision 9 (many records) (matches current revision 14).')).toBeVisible()
  expect(container.firstElementChild).not.toHaveClass('bg-stale-soft')
})

it('shows concise field delta chips and opens template comparison',()=>{
  const page={snapshotVersion:1,schemaRevisionId:'old',schemaRevisions:[old,current],values:[{schemaRevisionId:'old'}]} as DurablePage
  const state={status:'COMPLETED',strategy:'CATALOG',selection:{schemaRevisionId:'old'},schemaRevisions:[old,current]} as DurableRead
  const schemaDiff=diffSchemaRevisions(
    {recordDescription:'Records.',recordScope:'records',schemaNodes:[{id:'f-1',name:'pub_year',type:'integer'},{id:'f-2',name:'legacy_note',type:'string'}]},
    {recordDescription:'Records.',recordScope:'records',schemaNodes:[{id:'f-1',name:'pub_date',type:'date'},{id:'f-3',name:'shelfmark',type:'string'}]},
  )
  const onCompareTemplate=vi.fn()
  render(<ResultSchemaNotice page={page} state={state} current={current} controlled readOnly={false} schemaDiff={schemaDiff} onCompareTemplate={onCompareTemplate}/>)
  expect(screen.getByText('pub_year → pub_date')).toBeVisible()
  expect(screen.getByText('shelfmark')).toBeVisible()
  expect(screen.getByText('legacy_note')).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Compare template changes'}))
  expect(onCompareTemplate).toHaveBeenCalledWith('old','current')
})
