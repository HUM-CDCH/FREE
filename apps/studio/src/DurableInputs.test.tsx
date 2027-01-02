// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react'
import {afterEach,expect,it,vi} from 'vitest'
import type {DurableRead} from 'extraction/durable-types'
import {REFERENCE_ARTICLE} from 'extraction/extraction-method'
import type {ExtractionAttempt, ExtractionModelListing} from '../shared/extraction.contract'
import {DurableInputs} from './DurableInputs'
import {readExtractionModels} from './api'
import {durableRequest} from './durableExtractionApi'

vi.mock('./api',()=>({readExtractionModels:vi.fn()}))
vi.mock('./durableExtractionApi',()=>({durableRequest:vi.fn(),durableRoot:(id:string)=>`/api/extractions/${id}/durable`}))
afterEach(()=>{cleanup();vi.resetAllMocks()})

const boundedArticle = { context: 'bounded', context_tokens: 8192, overlap_passages: 0, grounding: 'semantic', grounding_overflow: 'windows' }

const deployment: ExtractionModelListing = {
  defaults: { fields: 'instruct', reasoning: 'instruct' },
  textDefaults: { fields: 'nuextract', reasoning: 'instruct' },
  models: [
    { key: 'instruct', repo: 'Page reader', roles: ['fields', 'reasoning'], reachable: true, serving: true },
    { key: 'nuextract', repo: 'Text reader', roles: ['fields'], reachable: true, serving: true, images: false },
    { key: 'verifier', repo: 'Other checker', roles: ['reasoning'], reachable: true, serving: true },
  ],
}

it.each([
  { strategy: 'ARTICLE', settings: { article: REFERENCE_ARTICLE }, models: null, fields: 'Deployment default · Text reader', reasoning: 'Deployment default · Page reader' },
  { strategy: 'CATALOG', settings: { unified: { defaults: 12, entry_version: 11 } }, models: { reasoning: 'verifier' }, fields: 'Deployment default · Text reader', reasoning: 'Other checker' },
  { strategy: 'ARTICLE', settings: { reader: 'vision-v1' }, models: null, fields: 'Deployment default · Page reader', reasoning: 'Deployment default · Page reader' },
])('shows the defaults for $settings without pinning them on save', async ({ strategy, settings, models, fields, reasoning }) => {
  vi.mocked(readExtractionModels).mockResolvedValue(deployment)
  const method = { models, settings }
  const state = { controlVersion: 3, selection: { id: 'selection', schemaRevisionId: 'old', method } } as unknown as DurableRead
  vi.mocked(durableRequest).mockResolvedValue(state)
  render(<DurableInputs attempt={{extractionId:'extraction',strategy} as ExtractionAttempt}
    state={state} acknowledged={3} currentSchema="next" onSaved={vi.fn()} onEdited={async()=>{}} onCancel={vi.fn()}/>)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Field values model' })).toHaveTextContent(fields))
  expect(screen.getByRole('button', { name: 'Reasoning model' })).toHaveTextContent(reasoning)
  fireEvent.change(screen.getByRole('combobox', { name: /Template to use next/ }), { target: { value: 'next' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
  await waitFor(() => expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/selection', {
    expectedVersion: 3, schemaRevisionId: 'next', method,
  }))
  expect(readExtractionModels).toHaveBeenCalledOnce()
})

it.each(['ARTICLE', 'CATALOG'] as const)('keeps the PDF reader on %s template and field model changes', async strategy => {
  vi.mocked(readExtractionModels).mockResolvedValue({
    defaults: { fields: 'nuextract', reasoning: 'instruct' },
    models: ['instruct', 'nuextract', 'gliformer', 'verifier'].map(key => ({
      key, repo: key, roles: key === 'verifier' ? ['reasoning'] : ['fields'], reachable: true, serving: true,
    })),
  })
  const method = { models: null, settings: { reader: 'vision-v1' } }
  const state = { controlVersion: 3, selection: { id: 'selection', schemaRevisionId: 'old', method } } as unknown as DurableRead
  vi.mocked(durableRequest).mockResolvedValue(state)
  render(<DurableInputs attempt={{extractionId:'extraction',strategy} as ExtractionAttempt}
    state={state} acknowledged={3} currentSchema="next" onSaved={vi.fn()} onEdited={async()=>{}} onCancel={vi.fn()}/>)
  expect(await screen.findByText(/original PDF pages/)).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Advanced extraction' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Reasoning model' }))
  expect(screen.queryByRole('option', { name: /nuextract|gliformer/i })).toBeNull()
  fireEvent.click(await screen.findByRole('option', { name: 'verifier' }))
  fireEvent.change(screen.getByRole('combobox', { name: /Template to use next/ }), { target: { value: 'next' } })
  fireEvent.click(screen.getByRole('button', { name: 'Field values model' }))
  const option = await screen.findByRole('option', { name: 'instruct' })
  expect(screen.getByRole('option', { name: 'Deployment default · instruct' })).toBeVisible()
  expect(screen.queryByRole('option', { name: /nuextract|gliformer/i })).toBeNull()
  fireEvent.click(option)
  fireEvent.click(screen.getByRole('button', { name: 'Save pending inputs' }))
  await waitFor(() => expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/selection', {
    expectedVersion: 3, schemaRevisionId: 'next', method: { models: { fields: 'instruct', reasoning: 'verifier' }, settings: method.settings },
  }))
})

it.each([
  {strategy:'ARTICLE',settings:{article: REFERENCE_ARTICLE}},
  {strategy:'ARTICLE',settings:{article:{...REFERENCE_ARTICLE,batches_version:1}}},
  {strategy:'ARTICLE',settings:{article:{context:'full',context_tokens:12288,overlap_passages:0,
    grounding:'semantic',grounding_overflow:'windows',reading:'source_batch',document_overflow:'batches'}}},
  {strategy:'ARTICLE',settings:{article:{context:'full',context_tokens:12288,overlap_passages:0,
    grounding:'semantic',grounding_overflow:'windows'}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,entry_version:10}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,entry_version:11}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,entry_version:12}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,entry_version:13}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,entry_version:13,document_links:'lexical'}}},
  {strategy:'ARTICLE',settings:{article:boundedArticle}},
  {strategy:'ARTICLE',settings:{article:{...boundedArticle,grounding:'spans'}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,input_tokens:8192,output_tokens:1024,overlap:0,headings:false}}},
  {strategy:'CATALOG',settings:{unified:{defaults: 12,candidates:8}}},
])('can save unchanged $strategy inputs with pinned settings $settings',async({strategy,settings})=>{
  vi.mocked(readExtractionModels).mockResolvedValue({defaults:{fields:'instruct',reasoning:'instruct'},models:[]} as never)
  const state={controlVersion:3,selection:{id:'selection',schemaRevisionId:'schema',method:{models:null,settings},resolved:{}},pendingSelection:null} as unknown as DurableRead
  vi.mocked(durableRequest).mockResolvedValue(state)
  const onSaved=vi.fn()
  render(<DurableInputs attempt={{extractionId:'extraction',strategy} as ExtractionAttempt} state={state} acknowledged={3} currentSchema='schema' onSaved={onSaved} onEdited={async()=>{}} onCancel={vi.fn()}/>)
  const save=await screen.findByRole('button',{name:'Save pending inputs'})
  expect(screen.queryByRole('alert')).toBeNull()
  expect(save).toBeEnabled()
  expect(screen.getByText(strategy==='ARTICLE'?'One record per document':'Many records per document',{selector:'span'})).toBeVisible()
  // A unified Extraction's editor shows the defaults version it runs under.
  if('unified' in settings&&settings.unified&&Object.keys(settings.unified).length===1)expect(screen.getByText(`Service defaults, version ${settings.unified.defaults}`)).toBeInTheDocument()
  fireEvent.click(save)
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/selection',{
    expectedVersion:3,schemaRevisionId:'schema',method:{models:null,settings},
  }))
  expect(onSaved).toHaveBeenCalledOnce()
})

it('an Article input editor always previews the explicit settings Save sends',async()=>{
  vi.mocked(readExtractionModels).mockResolvedValue({defaults:{fields:'instruct',reasoning:'instruct'},models:[]} as never)
  const selectByLabel=(picker:HTMLElement,label:string)=>{
    const option=within(picker).getByRole('option',{name:label}) as HTMLOptionElement
    fireEvent.change(picker,{target:{value:option.value}})
  }
  for (const [batchesVersion, expectedText] of [[1, '1'], [2, '2']] as const) {
    const state={controlVersion:3,selection:{id:'selection',schemaRevisionId:'schema',method:{models:null,settings:{article:{...REFERENCE_ARTICLE,batches_version:batchesVersion}}},resolved:{}},pendingSelection:null} as unknown as DurableRead
    const rendered=render(<DurableInputs attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} state={state} acknowledged={3} currentSchema='schema' onSaved={vi.fn()} onEdited={async()=>{}} onCancel={vi.fn()}/>)
    await screen.findByRole('button',{name:'Save pending inputs'})
    const view=screen.getByRole('combobox',{name:'One-record setting'})
    const show=(title:string)=>fireEvent.change(view,{target:{value:(within(view).getAllByRole('option') as HTMLOptionElement[]).find(option=>option.textContent===title||option.textContent?.startsWith(`${title}: `))!.value}})
    show('Technical details')
    expect(screen.getByRole('heading',{name:'strategy'})).toBeVisible()
    const requestPicker=screen.getByRole('combobox',{name:'Request option'})
    expect(within(requestPicker).getByRole('option',{name:'article.context'})).toBeInTheDocument()
    selectByLabel(requestPicker,'article.batches_version')
    const bvHeading=screen.getByRole('heading',{name:'article.batches_version'})
    expect(bvHeading).toBeVisible()
    expect(within(bvHeading.parentElement!).getByText(expectedText,{selector:'pre'})).toBeVisible()
    show('Source context')
    fireEvent.click(screen.getByRole('radio',{name:'Bounded source units'}))
    show('Technical details')
    const updatedPicker=screen.getByRole('combobox',{name:'Request option'})
    expect(within(updatedPicker).getByRole('option',{name:'article.context'})).toBeInTheDocument()
    expect(within(updatedPicker).queryByRole('option',{name:'article.batches_version'})).toBeNull()
    rendered.unmount()
  }

  // Catalog Technical details preserves historical entry_version pins and shows entry_version: 13 for v13 selections.
  for (const entryVersion of [11, 13] as const) {
    const catState={controlVersion:4,selection:{id:'selection',schemaRevisionId:'schema',method:{models:null,settings:{unified:{defaults:12,entry_version:entryVersion}}},resolved:{}},pendingSelection:null} as unknown as DurableRead
    const rendered=render(<DurableInputs attempt={{extractionId:'extraction',strategy:'CATALOG'} as ExtractionAttempt} state={catState} acknowledged={4} currentSchema='schema' onSaved={vi.fn()} onEdited={async()=>{}} onCancel={vi.fn()}/>)
    await screen.findByRole('button',{name:'Save pending inputs'})
    const catView=screen.getByRole('combobox',{name:'Many-records setting'})
    selectByLabel(catView,'Effective settings')
    fireEvent.click(screen.getByText('Technical details'))
    expect(screen.getByText(new RegExp(`"entry_version": ${entryVersion}`))).toBeVisible()
    rendered.unmount()
  }
})

const article=boundedArticle
const inputs=(id:string,context_tokens:number)=>({id,schemaRevisionId:'schema',method:{models:null,settings:{article:{...article,context_tokens}}},resolved:{}})
const active=inputs('active',8192)
const read=(controlVersion:number,pendingSelection:unknown,selection:unknown=active)=>({controlVersion,selection,pendingSelection}) as unknown as DurableRead
/** The editor as "Change inputs" opens it: under the editing acknowledgement `state` was read at. It returns a poll. */
const open=(state:DurableRead,{onSaved=vi.fn(),onEdited=vi.fn(async()=>{}),onCancel=vi.fn()}={})=> {
  vi.mocked(readExtractionModels).mockResolvedValue({defaults:{fields:'instruct',reasoning:'instruct'},models:[]} as never)
  const props={attempt:{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt,acknowledged:state.controlVersion,currentSchema:'schema',onSaved,onEdited,onCancel}
  const view=render(<DurableInputs {...props} state={state}/>)
  return (next:DurableRead)=>view.rerender(<DurableInputs {...props} state={next}/>)
}
const ceiling=()=>screen.getByLabelText('Context ceiling')
const save=()=>screen.getByRole('button',{name:'Save pending inputs'})
const selected=(expectedVersion:number,context_tokens:number)=>({expectedVersion,schemaRevisionId:'schema',method:{models:null,settings:{article:{...article,context_tokens}}}})

it('keeps every change local to the edit session and saves the draft under its editing acknowledgement',async()=>{
  open(read(4,active))
  for(const text of ['9','90','900','9000'])fireEvent.change(ceiling(),{target:{value:text}})
  fireEvent.click(save())
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledOnce())
  expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/selection',selected(4,9000))
})

it.each([
  {change:'adopts',next:read(5,null,inputs('pending',10000))},
  {change:'discards',next:read(5,null)},
  {change:'replaces',next:read(5,inputs('other',12288))},
])('keeps the draft and offers Reload draft instead of Save once another view $change the pending inputs',({next})=>{
  const poll=open(read(4,inputs('pending',10000)))
  fireEvent.change(ceiling(),{target:{value:'9000'}})
  poll(next)
  expect(ceiling()).toHaveValue('9000')
  expect(screen.getByRole('button',{name:'Reload draft'})).toBeEnabled()
  expect(save()).toBeDisabled()
  expect(durableRequest).not.toHaveBeenCalled()
})

it('reloads the saved inputs under a new editing acknowledgement once the pending inputs are gone',async()=>{
  const onEdited=vi.fn(async()=>{})
  const poll=open(read(4,inputs('pending',10000)),{onEdited})
  fireEvent.change(ceiling(),{target:{value:'9000'}})
  const discarded=read(5,null)
  poll(discarded)
  vi.mocked(durableRequest).mockResolvedValueOnce(discarded).mockResolvedValueOnce({controlVersion:6})
  fireEvent.click(screen.getByRole('button',{name:'Reload draft'}))
  await waitFor(()=>expect(ceiling()).toHaveValue('8192'))
  expect(durableRequest).toHaveBeenLastCalledWith('/api/extractions/extraction/durable/control',{id:expect.any(String),expectedVersion:5,action:'editing'})
  await waitFor(()=>expect(onEdited).toHaveBeenCalledOnce())
  poll(read(6,active))
  expect(screen.queryByRole('button',{name:'Reload draft'})).toBeNull()
  fireEvent.click(save())
  await waitFor(()=>expect(durableRequest).toHaveBeenLastCalledWith('/api/extractions/extraction/durable/selection',selected(6,8192)))
})

it('reloads replaced pending inputs as they are, without acknowledging editing again',async()=>{
  const poll=open(read(4,inputs('pending',10000)))
  fireEvent.change(ceiling(),{target:{value:'9000'}})
  poll(read(5,inputs('other',12288)))
  fireEvent.click(screen.getByRole('button',{name:'Reload draft'}))
  await waitFor(()=>expect(ceiling()).toHaveValue('12288'))
  fireEvent.click(save())
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledOnce())
  expect(durableRequest).toHaveBeenCalledWith('/api/extractions/extraction/durable/selection',selected(5,12288))
})

it('keeps the draft and shows the server’s message when Save conflicts',async()=>{
  const onSaved=vi.fn()
  open(read(4,active),{onSaved})
  fireEvent.change(ceiling(),{target:{value:'9000'}})
  vi.mocked(durableRequest).mockRejectedValueOnce(new Error('The Extraction changed. Reload to review the saved state.'))
  fireEvent.click(save())
  expect(await screen.findByRole('alert')).toHaveTextContent('The Extraction changed. Reload to review the saved state.')
  expect(ceiling()).toHaveValue('9000')
  expect(onSaved).not.toHaveBeenCalled()
})

it('clears batches_version when switching an Article selection from full source_spans to bounded and derives v2 when switching back',async()=>{
  vi.mocked(readExtractionModels).mockResolvedValue({defaults:{fields:'instruct',reasoning:'instruct'},models:[]} as never)
  const fullState={controlVersion:3,selection:{id:'selection',schemaRevisionId:'schema',method:{models:null,settings:{article:REFERENCE_ARTICLE}},resolved:{}},pendingSelection:null} as unknown as DurableRead
  vi.mocked(durableRequest).mockResolvedValue(fullState)
  const first=render(<DurableInputs attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} state={fullState} acknowledged={3} currentSchema='schema' onSaved={vi.fn()} onEdited={async()=>{}} onCancel={vi.fn()}/>)
  await screen.findByRole('button',{name:'Save pending inputs'})
  const view=screen.getByRole('combobox',{name:'One-record setting'})
  fireEvent.change(view,{target:{value:(within(view).getAllByRole('option') as HTMLOptionElement[]).find(option=>option.textContent?.startsWith('Source context'))!.value}})
  fireEvent.click(screen.getByRole('radio',{name:'Bounded source units'}))
  fireEvent.click(screen.getByRole('button',{name:'Save pending inputs'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledOnce())
  const boundedCall=vi.mocked(durableRequest).mock.calls[0]?.[1] as {method:{settings:{article:Record<string,unknown>}}}
  expect(boundedCall.method.settings.article.context).toBe('bounded')
  expect(boundedCall.method.settings.article.batches_version).toBeUndefined()
  first.unmount()
  vi.mocked(durableRequest).mockClear()
  const boundedState={controlVersion:4,selection:{id:'selection',schemaRevisionId:'schema',method:{models:null,settings:{article:boundedArticle}},resolved:{}},pendingSelection:null} as unknown as DurableRead
  render(<DurableInputs attempt={{extractionId:'extraction',strategy:'ARTICLE'} as ExtractionAttempt} state={boundedState} acknowledged={4} currentSchema='schema' onSaved={vi.fn()} onEdited={async()=>{}} onCancel={vi.fn()}/>)
  await screen.findByRole('button',{name:'Save pending inputs'})
  const view2=screen.getByRole('combobox',{name:'One-record setting'})
  fireEvent.change(view2,{target:{value:(within(view2).getAllByRole('option') as HTMLOptionElement[]).find(option=>option.textContent?.startsWith('Source context'))!.value}})
  fireEvent.click(screen.getByRole('radio',{name:'Full source'}))
  fireEvent.click(screen.getByRole('button',{name:'Save pending inputs'}))
  await waitFor(()=>expect(durableRequest).toHaveBeenCalledOnce())
  const restoredCall=vi.mocked(durableRequest).mock.calls[0]?.[1] as {method:{settings:{article:Record<string,unknown>}}}
  expect(restoredCall.method.settings.article.context).toBe('full')
  expect(restoredCall.method.settings.article.reading).toBe('source_spans')
  expect(restoredCall.method.settings.article.batches_version).toBe(2)
})

it('closes without saving on Cancel, keeping whatever was edited out of the Extraction',async()=>{
  const onSaved=vi.fn(),onCancel=vi.fn()
  open(read(4,active),{onSaved,onCancel})
  fireEvent.change(ceiling(),{target:{value:'9000'}})
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  expect(onCancel).toHaveBeenCalledOnce()
  expect(durableRequest).not.toHaveBeenCalled()
  expect(onSaved).not.toHaveBeenCalled()
})
