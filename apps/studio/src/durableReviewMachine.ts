import { assign, fromPromise, setup } from 'xstate'
import type { DurablePage,DurableHistory,DurableCorrectionReceipt } from 'extraction/durable-types'
import { reviewedValue } from 'extraction/value-disagreement'
import { assertDefaultDurableApiAllowed, defaultHttpDurableApi, getDefaultDurableApi, type DurableApi, type DurableCorrectionSaveBody } from './durableApi'
import { durableRequest, durableRoot } from './durableExtractionApi'

type Value=DurablePage['values'][number]
type Draft={choices?:{path:string[];value:unknown}[];value:unknown;included:boolean;evidence:{anchorId:string;occurrenceIds:string[]}[]}
export type ReviewMachineApi = Pick<DurableApi, 'readValue' | 'saveCorrection' | 'readHistory'>
export const reviewRevision = (value: Value) =>
  value.reviewRevision ?? value.correction?.revision ?? value.historicalCorrection?.revision ?? 0
type Action='APPROVED'|'EDITED'|'REJECTED'|'PENDING'
export type ReviewAcknowledgement=DurableCorrectionReceipt & {extractionId:string;valueId:string;action:Action}
export function reviewDraft(value:Value):Draft {
  const decision=value.correction?.decision
  return {value:reviewedValue(value),...(decision?.choices?{choices:decision.choices}:{}),
    // A cell decision is never guidance; the whole edit that follows it starts as any whole edit does.
    included:decision?.approvedCells===undefined?decision?.included??true:true,evidence:decision?.evidence??[]}
}
/** Polling changes the view; it never replaces a researcher's open draft. */
export const durableReviewMachine=setup({
  types:{} as {context:{extractionId:string;value:Value;snapshotVersion:number;api?:ReviewMachineApi;draft:Draft;action:Action;comparing:boolean;error:string|null;acknowledgement:ReviewAcknowledgement|null};input:{extractionId:string;value:Value;snapshotVersion:number;api?:ReviewMachineApi};events:{type:'edit';draft:Draft}|{type:'save';action:Action}|{type:'undo'}|{type:'cancel'}|{type:'refresh'}
    /** A newer revision of the value was read (another view saved it): the review goes on from it. */
    |{type:'rebase';value:Value}},
  actions:{chooseAction:assign({action:({event,context})=>event.type==='save'?event.action:context.action})},
  actors:{
    loadSaved:fromPromise(async({input}:{input:{extractionId:string;valueId:string;snapshotVersion:number;api?:ReviewMachineApi}})=>{
      const api=input.api??getDefaultDurableApi()
      return api.readValue(input.extractionId,input.valueId,{snapshotVersion:input.snapshotVersion})
    }),
    save:fromPromise(async({input}:{input:{extractionId:string;valueId:string;body:DurableCorrectionSaveBody;api?:ReviewMachineApi}})=>{
      const api=input.api??getDefaultDurableApi()
      return api.saveCorrection(input.extractionId,input.valueId,input.body)
    }),
    loadPrevious:fromPromise(async({input}:{input:{extractionId:string;value:Value;snapshotVersion:number;api?:ReviewMachineApi}})=> {
      const api=input.api??getDefaultDurableApi()
      const current=input.value.correction??input.value.historicalCorrection
      const history=api.readHistory===defaultHttpDurableApi.readHistory
        ? (assertDefaultDurableApiAllowed(), await durableRequest<DurableHistory>(`${durableRoot(input.extractionId)}/history`))
        : await api.readHistory(input.extractionId, undefined, { valueId: input.value.id, includeSnapshots: false })
      const wholeDecisions=history.corrections.filter(correction=>correction.valueId===input.value.id&&correction.decision?.approvedCells===undefined)
      const whole=current?.decision.approvedCells===undefined ? current :
        wholeDecisions.findLast(correction=>correction.revision<current.revision)
      const previous=wholeDecisions.findLast(correction=>correction.revision<(whole?.revision??0))
      if(!previous)return {action:'PENDING' as Action,draft:{value:input.value.modelValue,included:false,evidence:[]}}
      // Reuse the reader's producing-type projection. Undo never restores an
      // incompatible decision or invents child intent from an old whole value.
      const page=await api.readValue(input.extractionId,input.value.id,{snapshotVersion:input.snapshotVersion,feedbackVersion:previous.feedbackVersion})
      const value=page.values[0]
      if(!value?.correction)throw new Error('The previous decision does not fit this model version. Open its historical review.')
      return {action:value.correction.decision.action as Action,draft:reviewDraft(value)}
    })},
}).createMachine({
  id:'durableReview',initial:'viewing',
  context:({input})=>({...input,draft:reviewDraft(input.value),action:'PENDING',comparing:false,error:null,acknowledgement:null}),
  states:{
    // A rebase is taken at rest; with a draft kept from a failed save the two are compared, as after a reload. A save
    // in flight ignores it: its answer decides.
    viewing:{on:{edit:{target:'editing',actions:assign({draft:({event})=>event.draft,error:null})},save:{target:'saving',actions:'chooseAction'},undo:{target:'undoing'},
      rebase:{actions:assign({value:({event})=>event.value,draft:({event})=>reviewDraft(event.value)})}}},
    editing:{on:{edit:{actions:assign({draft:({event})=>event.draft})},save:{target:'saving',actions:'chooseAction'},undo:{target:'undoing'},refresh:{target:'reloading'},cancel:{target:'viewing',actions:assign({error:null})},
      rebase:{actions:assign({value:({event})=>event.value,comparing:true})}}},
    undoing:{invoke:{src:'loadPrevious',input:({context})=>({extractionId:context.extractionId,value:context.value,snapshotVersion:context.snapshotVersion,api:context.api}),onDone:{target:'saving',actions:assign({draft:({event})=>event.output.draft,action:({event})=>event.output.action})},onError:{target:'editing',actions:assign({error:({event})=>event.error instanceof Error?event.error.message:'Unable to load the previous decision.'})}}},
    saving:{invoke:{src:'save',input:({context})=>({extractionId:context.extractionId,valueId:context.value.id,api:context.api,body:{expectedRevision:reviewRevision(context.value),snapshotVersion:context.snapshotVersion,action:context.action,value:context.draft.value,included:context.draft.included,evidence:context.draft.evidence,...(context.action==='APPROVED' && context.draft.choices?{choices:context.draft.choices}:{})}}),onDone:{target:'saved',actions:assign({acknowledgement:({event,context})=>({...event.output,extractionId:context.extractionId,valueId:context.value.id,action:context.action})})},onError:{target:'editing',actions:assign({error:({event})=>event.error instanceof Error?event.error.message:'Unable to save. Your draft is still here.'})}}},
    reloading:{invoke:{src:'loadSaved',input:({context})=>({extractionId:context.extractionId,valueId:context.value.id,snapshotVersion:context.snapshotVersion,api:context.api}),onDone:{target:'editing',actions:assign({value:({event,context})=>event.output.values[0]??context.value,comparing:true,error:null})},onError:{target:'editing',actions:assign({error:'Unable to reload the saved decision. Your draft is still here.'})}}},
    saved:{type:'final'},
  },
})
