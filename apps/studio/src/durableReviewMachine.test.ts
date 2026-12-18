import { createActor,waitFor } from 'xstate'
import { describe,it,expect,vi,afterEach } from 'vitest'
import { durableReviewMachine } from './durableReviewMachine'
import type { DurablePage } from 'extraction/durable-types'

vi.mock('./auth/authenticatedFetch',()=>({authenticatedFetch:(...args:unknown[])=>fetch(...args as Parameters<typeof fetch>)}))
afterEach(()=>vi.unstubAllGlobals())
describe('retained value review',()=> {
  it.each([false,true])('appends the prior whole decision on Undo and guards concurrent writes (conflict=%s)',async conflict=>{
    const prior={revision:1,feedbackVersion:1,decision:{action:'EDITED',value:{a:10,b:2},included:false,evidence:[{anchorId:'own',occurrenceIds:['one']}]}}
    const value={id:'value',modelValue:{a:1,b:2},correction:{revision:2,decision:{action:'REJECTED',included:false,evidence:[]}},historicalCorrection:null} as DurablePage['values'][number]
    const requests:unknown[]=[]
    vi.stubGlobal('fetch',vi.fn(async(url:string,options?:RequestInit)=> {
      if(url.endsWith('/history'))return Response.json({corrections:[{...prior,valueId:'value'}]})
      if(!options?.body)return Response.json({values:[{...value,correction:prior}]})
      requests.push(JSON.parse(String(options.body)))
      return conflict?Response.json({error:{message:'Another view saved a newer correction.'}},{status:409}):Response.json({id:'correction-3',revision:3,feedbackVersion:8,included:false})
    }))
    const actor=createActor(durableReviewMachine,{input:{extractionId:'extraction',value,snapshotVersion:7}}).start()
    actor.send({type:'undo'})
    await waitFor(actor,s=>conflict?s.matches('editing')&&s.context.error!==null:s.matches('saved'))
    expect(requests).toEqual([{expectedRevision:2,snapshotVersion:7,action:'EDITED',value:{a:10,b:2},included:false,evidence:[{anchorId:'own',occurrenceIds:['one']}]}])
    if(!conflict)expect(actor.getSnapshot().context.acknowledgement).toEqual({id:'correction-3',extractionId:'extraction',valueId:'value',revision:3,feedbackVersion:8,included:false,action:'EDITED'})
    if(conflict) {
      expect(actor.getSnapshot().context.acknowledgement).toBeNull()
      expect(actor.getSnapshot().context.draft.value).toEqual({a:10,b:2})
      expect(actor.getSnapshot().context.error).toContain('newer correction')
    }
    actor.stop()
  })

  it('uses PENDING only when Undo has no previous saved decision',async()=>{
    const value={id:'value',modelValue:false,correction:{revision:1,decision:{action:'EDITED',value:true,included:true,evidence:[]}}} as DurablePage['values'][number]
    const fetcher=vi.fn(async(url:string,options?:RequestInit)=> {
      if(options?.body)expect(JSON.parse(String(options.body))).toEqual({expectedRevision:1,snapshotVersion:7,action:'PENDING',value:false,included:false,evidence:[]})
      return url.endsWith('/history')?Response.json({corrections:[]}):Response.json({id:'undo-correction',revision:2,feedbackVersion:5,included:false})
    })
    vi.stubGlobal('fetch',fetcher)
    const actor=createActor(durableReviewMachine,{input:{extractionId:'extraction',value,snapshotVersion:7}}).start()
    actor.send({type:'undo'});await waitFor(actor,s=>s.matches('saved'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(actor.getSnapshot().context.acknowledgement).toEqual({id:'undo-correction',extractionId:'extraction',valueId:'value',revision:2,feedbackVersion:5,included:false,action:'PENDING'})
    actor.stop()
  })

  it('keeps incompatible previous decisions in history without saving them on Undo',async()=>{
    const value={id:'value',modelValue:42,correction:{revision:2,decision:{action:'EDITED',value:43,included:true,evidence:[]}}} as DurablePage['values'][number]
    const fetcher=vi.fn(async(url:string)=>url.endsWith('/history')?Response.json({corrections:[{extractionId:'extraction',valueId:'value',revision:1,feedbackVersion:1}]}):Response.json({values:[{...value,correction:null,historicalCorrection:{revision:1}}]}))
    vi.stubGlobal('fetch',fetcher)
    const actor=createActor(durableReviewMachine,{input:{extractionId:'extraction',value,snapshotVersion:7}}).start()
    actor.send({type:'undo'});await waitFor(actor,s=>s.matches('editing')&&s.context.error!==null)
    expect(actor.getSnapshot().context.error).toContain('does not fit this model version')
    expect(fetcher.mock.calls.length).toBe(2)
    actor.stop()
  })

  it('reopens the saved correction, Evidence and inclusion without resetting the researcher decision',()=> {
    const value={modelValue:'original',correction:{decision:{action:'EDITED',value:'corrected',included:false,evidence:[{anchorId:'own-anchor',occurrenceIds:['own-occurrence']}]}}} as DurablePage['values'][number]
    const actor=createActor(durableReviewMachine,{input:{extractionId:'extraction',value,snapshotVersion:7}}).start()
    expect(actor.getSnapshot().context.draft).toEqual({value:'corrected',included:false,evidence:[{anchorId:'own-anchor',occurrenceIds:['own-occurrence']}]})
    actor.stop()
  })
  it('retains a typed draft after conflict and reloads the saved version before an explicit retry',async()=> {
    const value={id:'value',recordId:'document',fieldId:'flag',path:['records',0,'flag'],selectionId:'selection',schemaRevisionId:'schema',node:{id:'flag',name:'flag',type:'boolean'},modelValue:false,evidence:[],links:[],grounding:'ungrounded',processing:'saved',lineage:[],correction:null,historicalCorrection:null,correctionCompatibility:'compatible'} as DurablePage['values'][number]
    const requests:unknown[]=[]
    vi.stubGlobal('fetch',vi.fn(async(_url:string,options?:RequestInit)=> {
      if(!options?.body)return Response.json({values:[{...value,correction:{revision:1,decision:{action:'EDITED',value:false}}}]})
      const body=JSON.parse(String(options.body));requests.push(body)
      return body.expectedRevision===0?Response.json({error:{message:'Another view saved a newer correction.'}},{status:409}):Response.json({id:'correction-2',revision:2,feedbackVersion:7,included:true})
    }))
    const actor=createActor(durableReviewMachine,{input:{extractionId:'extraction',value,snapshotVersion:7}}).start()
    actor.send({type:'edit',draft:{value:true,included:true,evidence:[]}})
    actor.send({type:'save',action:'EDITED'})
    await waitFor(actor,s=>s.matches('editing')&&s.context.error!==null)
    expect(actor.getSnapshot().context.draft.value).toBe(true)
    expect(actor.getSnapshot().context.acknowledgement).toBeNull()
    actor.send({type:'refresh'})
    await waitFor(actor,s=>s.matches('editing')&&s.context.value.correction?.revision===1)
    expect(actor.getSnapshot().context.draft.value).toBe(true)
    actor.send({type:'save',action:'EDITED'})
    await waitFor(actor,s=>s.matches('saved'))
    expect(actor.getSnapshot().context.acknowledgement).toEqual({id:'correction-2',extractionId:'extraction',valueId:'value',revision:2,feedbackVersion:7,included:true,action:'EDITED'})
    expect(requests).toEqual([{expectedRevision:0,snapshotVersion:7,action:'EDITED',value:true,included:true,evidence:[]},{expectedRevision:1,snapshotVersion:7,action:'EDITED',value:true,included:true,evidence:[]}])
    actor.stop()
  })

  it('goes on from a newer revision read for its value: taken at rest, compared with a kept draft, ignored while saving',async()=> {
    const value={id:'value',modelValue:'read',correction:null,historicalCorrection:null} as DurablePage['values'][number]
    const newer={...value,correction:{revision:3,decision:{action:'EDITED',value:'other view',included:true,evidence:[]}}} as DurablePage['values'][number]
    let answer=()=>{}
    vi.stubGlobal('fetch',vi.fn(()=>new Promise<Response>(resolve=>{answer=()=>resolve(Response.json({error:{message:'Another view saved a newer correction.'}},{status:409}))})))
    const actor=createActor(durableReviewMachine,{input:{extractionId:'extraction',value,snapshotVersion:7}}).start()
    actor.send({type:'rebase',value:newer})
    expect(actor.getSnapshot().context).toMatchObject({value:newer,draft:{value:'other view'},comparing:false})
    actor.send({type:'edit',draft:{value:'mine',included:true,evidence:[]}})
    actor.send({type:'save',action:'EDITED'})
    const newest={...newer,correction:{...newer.correction,revision:4}} as DurablePage['values'][number]
    actor.send({type:'rebase',value:newest})
    expect(actor.getSnapshot().context.value).toBe(newer)
    answer()
    await waitFor(actor,s=>s.matches('editing')&&s.context.error!==null)
    actor.send({type:'rebase',value:newest})
    expect(actor.getSnapshot().context).toMatchObject({value:newest,draft:{value:'mine'},comparing:true})
    actor.stop()
  })

  it('requests compact value-scoped history without snapshots when Undo uses an injected DurableApi',async()=>{
    const prior={revision:1,feedbackVersion:1,decision:{action:'EDITED',value:'Earlier',included:true,evidence:[]}}
    const value={id:'val-42',modelValue:'Original',correction:{revision:2,decision:{action:'REJECTED',included:false,evidence:[]}},historicalCorrection:null} as DurablePage['values'][number]
    const readHistory=vi.fn(async()=>({selections:[],snapshots:[],corrections:[{...prior,valueId:'val-42'}]}) as never)
    const readValue=vi.fn(async()=>({values:[{...value,correction:prior}]}) as never)
    const saveCorrection=vi.fn(async()=>({id:'corr-3',revision:3,feedbackVersion:4,included:true}) as never)
    const actor=createActor(durableReviewMachine,{
      input:{extractionId:'ext-99',value,snapshotVersion:7,api:{readHistory,readValue,saveCorrection}},
    }).start()
    actor.send({type:'undo'})
    await waitFor(actor,s=>s.matches('saved'))
    expect(readHistory).toHaveBeenCalledWith('ext-99',undefined,{valueId:'val-42',includeSnapshots:false})
    expect(saveCorrection).toHaveBeenCalledWith('ext-99','val-42',expect.objectContaining({
      expectedRevision:2,snapshotVersion:7,action:'EDITED',value:'Earlier',
    }))
    actor.stop()
  })
})
