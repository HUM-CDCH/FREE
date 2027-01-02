import { canonicalPackageStore, pool, type ResearcherProjectStore } from 'db'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExtractionError } from 'extraction'
import { createDurableRepository, DurableNotFound } from 'extraction/durable'
import * as dbos from '../server/dbos.js'
import { parsedDocumentFromKeiExp } from './_kei_exp.js'
import { createResearcherApiHandlers, discoveryProgress } from './durable_extractions'

vi.mock('extraction/durable', async importOriginal => ({
  ...await importOriginal<typeof import('extraction/durable')>(),
  createDurableRepository: vi.fn(),
}))
vi.mock('../server/durable-extraction-workflow.js', () => ({requestDurableReconciliation:vi.fn()}))
afterEach(()=>{vi.clearAllMocks();vi.restoreAllMocks()})
const id='00000000-0000-4000-8000-000000000001'
const request=()=>new Request(`https://localhost/api/extractions/${id}/durable`)
const store={researcherAccountId:'owner'} as ResearcherProjectStore

describe('durable extraction reads require an owned runtime head',()=> {
  it('returns 404 when no owned durable Extraction exists',async()=> {
    vi.mocked(createDurableRepository).mockReturnValue({read:vi.fn().mockRejectedValue(new DurableNotFound('That Extraction was not found.'))} as never)
    const response=await createResearcherApiHandlers(store).GET(request())
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({error:{code:'not_found'}})
  })
  it('keeps a missing coordination schema unavailable',async()=> {
    vi.mocked(createDurableRepository).mockReturnValue({read:vi.fn().mockRejectedValue(Object.assign(new Error('Unavailable'),{code:'42P01'}))} as never)
    const response=await createResearcherApiHandlers(store).GET(request())
    expect(response.status).toBe(503)
    expect(await response.json()).not.toHaveProperty('protocol')
  })
})

it.each(['ARTICLE', 'CATALOG'])('reads live PDF %s snapshots without polling historical preview calls', async strategy => {
  const state = { strategy, status: 'RUNNING', counts: { inFlight: 1 }, attempt: { id: 'attempt' },
    selection: { resolved: { options: { reader: 'vision-v1' } } } }
  vi.mocked(createDurableRepository).mockReturnValue({ read: vi.fn().mockResolvedValue(state) } as never)
  const query = vi.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as never)
  const events = vi.spyOn(dbos, 'studioDbos').mockReturnValue({ kei: { getEvent: vi.fn() } } as never)
  expect(await (await createResearcherApiHandlers(store).GET(request())).json()).toEqual(state)
  expect(query).not.toHaveBeenCalled()
  expect(events).not.toHaveBeenCalled()
})

it('allows corrections only for the direct boxes saved with this value', async () => {
  const sha256 = 'a'.repeat(64)
  const { document } = parsedDocumentFromKeiExp('synthetic', {
    result_version: 5, generation: 'g1', recipe: { source_sha256: sha256, transcriber: 'page_index', model: null },
    effective: { word_sources: ['none'] }, page_count: 1, started: null, seconds: 1, status: 'success',
    incomplete: null, pages: { '1': { sha256, complete: true } },
  }, [{ generation: 'g1', page: 1, size_pt: [600, 800], segments: [], complete: true, warnings: [] }],
  { sha256, originalFilename: 'sample.pdf', byteSize: 123 }, new Date('2026-01-01T00:00:00Z'))
  vi.spyOn(pool, 'query').mockResolvedValue({ rows: [{ artifactReference: 'fixture', artifactSha256: sha256 }] } as never)
  vi.spyOn(canonicalPackageStore, 'read').mockImplementation(async (_, part) =>
    ({ bytes: new TextEncoder().encode(part === 'source' ? JSON.stringify(document) : '') }) as never)
  const anchorId = 'b_p1_1000_2000_8000_3200'
  const occurrenceId = anchorId + '_0'
  const saved = { anchorId, occurrenceIds: [occurrenceId], producer: { kind: 'box', page: 1, text: 'Hill', boxes_pt: [[10, 20, 80, 32]] } }
  const saveCorrection = vi.fn(async (_id, _value, body, context) =>
    context({ evidence: [saved], grounding: 'grounded' }, body.evidence, 'revision'))
  vi.mocked(createDurableRepository).mockReturnValue({ saveCorrection } as never)
  const api = createResearcherApiHandlers(store)
  const correct = (chosen: string, occurrence: string) => api.POST(new Request(request().url + '/values/site', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'EDITED', value: 'Hill', evidence: [{ anchorId: chosen, occurrenceIds: [occurrence] }] }),
  }))
  const response = await correct(anchorId, occurrenceId)
  expect(response.status).toBe(200)
  const result = await response.json()
  expect(result.source).toEqual({ scope: 'correction-anchors', excerpts: [{ anchorId, occurrenceIds: [occurrenceId], text: 'Hill' }] })
  expect(result.modelEvidence[0].producer).not.toHaveProperty('boxes_pt')
  expect((await correct(anchorId, anchorId + '_1')).status).toBe(422)
  expect((await correct('b_p1_1100_2000_8000_3200', occurrenceId)).status).toBe(422)
})

it('keeps the successful Article root preview until the first snapshot and drops failed or superseded reads',async()=>{
  const state={status:'RUNNING',strategy:'ARTICLE',snapshotVersion:0,counts:{inFlight:1},attempt:{id:'attempt'},
    selection:{resolved:{options:{article:{reading:'source_batch'}}}}}
  vi.mocked(createDurableRepository).mockReturnValue({read:vi.fn().mockResolvedValue(state)} as never)
  const root={id:'root',stage:'record',inFlight:true,succeeded:false}
  let captures=[root]
  const query=vi.spyOn(pool,'query').mockImplementation(async()=>({rows:captures}) as never)
  const projected={values:{title:'Museum register',entries:null,total:null},open:[],record:0}
  const getEvent=vi.fn().mockResolvedValue(projected)
  vi.spyOn(dbos,'studioDbos').mockReturnValue({kei:{getEvent}} as never)
  const api=createResearcherApiHandlers(store)
  const preview=async()=>(await (await api.GET(request())).json()).fieldPreview
  const expected=[{capture:'root',...projected}]
  expect(await preview()).toEqual(expected)
  expect(query).toHaveBeenLastCalledWith(expect.any(String),[id,'attempt',true])
  state.counts.inFlight=0
  root.inFlight=false
  root.succeeded=true
  expect(await preview()).toEqual(expected)
  expect(getEvent).toHaveBeenLastCalledWith('kei-call:attempt:root','fields',0)
  root.succeeded=false
  expect(await preview()).toBeUndefined()
  root.succeeded=true
  captures=[root,{id:'retry',stage:'record',inFlight:true,succeeded:false}]
  expect(await preview()).toEqual([{capture:'retry',...projected}])
  captures[1]!.inFlight=false
  expect(await preview()).toBeUndefined()
  captures=[root]
  query.mockClear()
  state.snapshotVersion=1
  expect(await preview()).toBeUndefined()
  state.snapshotVersion=0
  state.status='PAUSED'
  expect(await preview()).toBeUndefined()
  expect(query).not.toHaveBeenCalled()
})

it.each(['invalid_schema_revision', 'invalid_extraction_method'] as const)(
  'preserves the %s refusal when saving revised inputs', async code => {
    const message = 'Choose a compatible template before applying these inputs.'
    const saveSelection = vi.fn().mockRejectedValue(new ExtractionError(code, message))
    vi.mocked(createDurableRepository).mockReturnValue({ saveSelection } as never)
    const response = await createResearcherApiHandlers(store).POST(new Request(request().url + '/selection', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ schemaRevisionId: id }),
    }))
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: { code, message } })
  },
)

it('scopes the cell decision path to the owning review repository',async()=> {
  const receipt={id:'correction',revision:1,feedbackVersion:1,included:false}
  const saveCellApproval=vi.fn().mockResolvedValue(receipt)
  vi.mocked(createDurableRepository).mockReturnValue({saveCellApproval} as never)
  const approval={snapshotVersion:1,expectedRevision:0,path:['records',0,'items',0,'title'],approved:true}
  const url=request().url+'/values/v%3Atable/cells'
  const handlers=createResearcherApiHandlers(store)
  const response=await handlers.POST(new Request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(approval)}))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(receipt)
  expect(createDurableRepository).toHaveBeenCalledWith(store.researcherAccountId)
  expect(saveCellApproval).toHaveBeenCalledWith(id,'v:table',approval)
  expect((await handlers.GET(new Request(url))).status).toBe(404)
})

describe('document history',()=> {
  const project='00000000-0000-4000-8000-000000000002', document='00000000-0000-4000-8000-000000000003'
  const historyRequest=(path=`${project}/source-documents/${document}`)=>new Request(`https://localhost/api/project-contexts/${path}/history`)
  const listed={truncated:false,extractions:[{extractionId:id,createdAt:'2026-10-28T10:00:00.000Z',status:'COMPLETED',strategy:'ARTICLE',
    batchExtractionId:null,sourceRevisionNumber:1,currentSource:true,schemaRevisions:[{schemaRevisionId:project,revisionNumber:2}],
    pendingSchemaRevision:null,finalizations:[{snapshotVersion:1,feedbackVersion:0,createdAt:'2026-10-28T11:00:00.000Z'}]}]}
  it('reads the owned document\'s Extractions uncached',async()=> {
    const documentHistory=vi.fn().mockResolvedValue(listed)
    vi.mocked(createDurableRepository).mockReturnValue({documentHistory} as never)
    const response=await createResearcherApiHandlers(store).GET(historyRequest())
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(await response.json()).toEqual(listed)
    expect(documentHistory).toHaveBeenCalledWith(project,document,undefined)
  })
  it('validates history cursors before reading and keeps the value anchor separate', async () => {
    const documentHistory = vi.fn().mockResolvedValue(listed)
    const valueHistory = vi.fn().mockResolvedValue({ truncated: false, readings: [], untraceableRevisions: 0, unmatched: 0 })
    vi.mocked(createDurableRepository).mockReturnValue({ documentHistory, valueHistory } as never)
    const handlers = createResearcherApiHandlers(store)
    const root = historyRequest().url
    expect((await handlers.GET(new Request(root + '?before=bad'))).status).toBe(422)
    expect(documentHistory).not.toHaveBeenCalled()
    expect((await handlers.GET(new Request(root + '?before=' + id))).status).toBe(200)
    expect(documentHistory).toHaveBeenCalledWith(project, document, id)
    expect((await handlers.GET(valueRequest(`extractionId=${id}&valueId=title&before=${project}`))).status).toBe(200)
    expect(valueHistory).toHaveBeenCalledWith(project, document, id, 'title', project)
  })
  it('refuses malformed identities before reading, and conceals a document outside the owned Project',async()=> {
    const documentHistory=vi.fn().mockRejectedValue(new DurableNotFound('That Source Document was not found in this Project.'))
    vi.mocked(createDurableRepository).mockReturnValue({documentHistory} as never)
    expect((await createResearcherApiHandlers(store).GET(historyRequest(`${project}/source-documents/NOT-A-UUID`))).status).toBe(422)
    expect((await createResearcherApiHandlers(store).GET(historyRequest(`00000000-0000-4000-8000-00000000000A/source-documents/${document}`))).status).toBe(422)
    expect(documentHistory).not.toHaveBeenCalled()
    const response=await createResearcherApiHandlers(store).GET(historyRequest())
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({error:{code:'not_found'}})
  })
  const valueRequest=(query:string)=>new Request(`https://localhost/api/project-contexts/${project}/source-documents/${document}/history/value?${query}`)
  const traced={truncated:false,untraceableRevisions:1,unmatched:2,readings:[{extractionId:id,createdAt:'2026-10-28T10:00:00.000Z',status:'COMPLETED',
    snapshotVersion:3,schemaRevision:{schemaRevisionId:project,revisionNumber:2},node:{id:'title-node',name:'title',type:'string'},processing:'saved',
    modelValue:'Old title',disagreement:null,decision:{action:'EDITED',value:'New title'},decisionIncompatible:false}]}
  it('reads one value\'s history from an owned Extraction of the document uncached',async()=> {
    const valueHistory=vi.fn().mockResolvedValue(traced)
    vi.mocked(createDurableRepository).mockReturnValue({valueHistory} as never)
    const response=await createResearcherApiHandlers(store).GET(valueRequest(`extractionId=${id}&valueId=v%3Atitle`))
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(await response.json()).toEqual(traced)
    expect(valueHistory).toHaveBeenCalledWith(project,document,id,'v:title',undefined)
  })
  it('refuses a missing or malformed Extraction or value before reading, and conceals one outside the document',async()=> {
    const valueHistory=vi.fn().mockRejectedValue(new DurableNotFound('That Extraction was not found for this Source Document.'))
    vi.mocked(createDurableRepository).mockReturnValue({valueHistory} as never)
    for(const query of ['valueId=title',`extractionId=${id}`,`extractionId=${id}&valueId=`,'extractionId=NOT-A-UUID&valueId=title',`extractionId=${id}&valueId=${'x'.repeat(513)}`])
      expect((await createResearcherApiHandlers(store).GET(valueRequest(query))).status).toBe(422)
    expect(valueHistory).not.toHaveBeenCalled()
    expect((await createResearcherApiHandlers(store).GET(valueRequest(`extractionId=${id}&valueId=title`))).status).toBe(404)
  })
})

describe('discovery progress',()=> {
  const attempt={id:'attempt',workflowId:'kei-durable:extraction:attempt'}
  it('lists the record starts of the windows read and those each window being read has generated so far, by its own lines',async()=> {
    const places:Record<string,unknown[][]>={'kei-call:attempt:call':[['L2','record','2'],['L1','other',null],['L9','record',null]],
      'kei-call:attempt:other':[['L1','record','3']]}
    const getEvent=vi.fn(async(workflow:string,key:string)=>workflow===attempt.workflowId&&key==='discovery'
      ?{found:[{segment:'p1_s0',label:'1'}],windows:[{capture:'call',lines:[{segment:'p2_s0'},{segment:'p2_s1'}]},
        {capture:'other',lines:[{segment:'p3_s0'}]}]}
      :key==='places'?places[workflow]??null:null)
    expect(await discoveryProgress(attempt,{getEvent} as never)).toEqual({found:[{segment:'p1_s0',label:'1'},{segment:'p2_s1',label:'2'},{segment:'p3_s0',label:'3'}]})
  })
  it('reads as none without an attempt, before the first event, or when the events cannot be read',async()=> {
    expect(await discoveryProgress(null,{getEvent:vi.fn()} as never)).toBeNull()
    expect(await discoveryProgress(attempt,{getEvent:vi.fn().mockResolvedValue(null)} as never)).toBeNull()
    expect(await discoveryProgress(attempt,{getEvent:vi.fn().mockRejectedValue(new Error('offline'))} as never)).toBeNull()
    // An event an earlier worker wrote (one `lines` for every capture) reads as none, never a wrong line.
    expect(await discoveryProgress(attempt,{getEvent:vi.fn(async(_workflow:string,key:string)=>key==='discovery'
      ?{found:[{segment:'p1_s0',label:'1'}],lines:[{segment:'p2_s0'}],captures:['call']}:[['L1','record','2']])} as never)).toBeNull()
  })
  it.each([['a Catalog whose records are all listed',{strategy:'CATALOG',records:[{ordinal:0,page:1}],recordsFinal:true}],['an Article',{strategy:'ARTICLE',records:null,recordsFinal:false}]])('adds no discovery to %s',async(_name,read)=> {
    const state={status:'RUNNING',...read,attempt}
    vi.mocked(createDurableRepository).mockReturnValue({read:vi.fn().mockResolvedValue(state)} as never)
    expect(await (await createResearcherApiHandlers(store).GET(request())).json()).toEqual(state)
  })
  it('adds discovery to a Catalog that lists only the records found so far',async()=> {
    const state={status:'RUNNING',strategy:'CATALOG',records:[{ordinal:0,page:1}],recordsFinal:false,attempt:null}
    vi.mocked(createDurableRepository).mockReturnValue({read:vi.fn().mockResolvedValue(state)} as never)
    expect(await (await createResearcherApiHandlers(store).GET(request())).json()).toEqual({...state,discovery:null})
  })
})
