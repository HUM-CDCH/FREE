import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useMachine } from '@xstate/react'
import type { DurablePage, DurableCellReceipt, DurableHistory, DurableHistorySummary } from 'extraction/durable-types'
import { durableSchemaNodes, type ExportChoices, type ExportFormat } from 'extraction-result-export'
import type { ExtractionAttempt } from '../shared/extraction.contract'
import { decodeParsedDocument, type ParsedDocument } from 'extraction/parsed-document'
import type { PinnedExtractionSource, DurableReviewProgress } from './durableExtractionApi'
import { useDurableApi, type DurableResultsFlushHandle } from './durableApi'
import { ApiRequestError } from './api'
import { transientReadError, useDurableReading, type DurableReader, type UnconfirmedCellChange } from './durableReader'
import { durableReviewMachine, reviewRevision, type ReviewAcknowledgement, type ReviewMachineApi } from './durableReviewMachine'
import Button from './ui/Button'
import ModalDialog from './ui/ModalDialog'
import { DurableInputs } from './DurableInputs'
import ExtractionResultExportControl from './ExtractionResultExportControl'
import ReviewRow, { type OccurrenceControl } from './ReviewRow'
import ProposedValueChange, { type ProposedChange } from './ProposedValueChange'
import type { PartPick } from './ui/ReviewedValueDisplay'
import ReviewFocus from './ReviewFocus'
import ReviewList from './ReviewList'
import ResultsHeader from './ResultsHeader'
import ResultsMenu, { type MenuItem } from './ResultsMenu'
import { isProducingValue } from '../shared/extractionResultDiff'
import { diffSchemaRevisions, type SchemaRevisionDiff } from '../shared/schemaChanges'
import { ResultSchemaNotice } from './ResultSchemaNotice'
import { PdfReadingWarnings } from './PdfReadingWarnings'
import { quietRevision, resultSchemaLabel, type CurrentResultSchema } from './resultSchema'
import { useSchemaRevisionDiff } from './useSchemaRevisionDiff'
import type { CompareOpenRequest } from './ExtractionCompareView'
import { correctionEvidenceLink, decidedCells, durableRailModel, durableRailRow, reviewState, evidenceColorVars, fieldColor, markValueId, statusLine, valueEvidenceLink, valueParts, type ReviewEvidenceLink, type RunProgress, type ValuePart } from './durableRailModel'
import { provisionalMarks } from './provisionalMarks'
import { recordBlocks, type RecordBlock } from './recordBlocks'
import type { MarkInfo, MarkOccurrence } from './useEvidenceOverlays'
import { checkFirst, hasPriority, nextToCheck, oneByOneQueue, previousInQueue, reviewReason, rowReason, type QueueItem } from './reviewQueue'
import { useReviewLearning, type ReviewMove } from './reviewLearning'
import { fieldWords, passesFilter, shownValue, stateLabel, type RailRecord, type RailRow, type ValueFilter } from './reviewVocabulary'
import type { EvidenceLink } from 'extraction/durable-types'
import type { SelectionChannel } from './selectionChannel'
import { matchValueOccurrence, sourceEvidenceLinks, valueOccurrences } from './evidenceNavigation'
import { boxAnchorPage, withBoxEvidence } from './boxEvidence'
import { scrollWithinPane } from './scrollWithinPane'
import {savedCorrectionHref,type SavedCorrectionLink,type SavedReviewCut} from './durableReviewLinks'
import { keyAction } from './reviewKeys'
import { tableCellReview } from 'extraction/table-cell-review'
import { applyCellReceipt, initialResults, resultsReducer, resultsView, type Cut } from './resultsState'
import { draftScope, type CellDrafts } from './cellDrafts'
import { editable } from './partReview'

type Value=DurablePage['values'][number]
type CellChange={parts:readonly ValuePart[];approved?:boolean;value?:unknown}
const inputClass='w-full rounded-md border border-line bg-surface px-3 py-2 text-secondary text-ink focus-visible:outline-accent'
const linkClass='cursor-pointer text-accent underline'
/** Admitted work whose lifecycle can still change without a researcher's command. */
const ACTIVE:ReadonlySet<string>=new Set(['QUEUED','RUNNING','PAUSING','STOPPING'])

function ValueReview({id,projectId,sourceDocumentId,article,value,snapshotVersion,document,recordLabel,newer=false,foreign=false,onFirstSource,onSaved,onSaveStart,onSaveEnd,onWholeSaveStart,onWholeSaveEnd,onWholeSaveDetach,onTrackSave,onSaveError,onClearSaveError,onClose,focus,onNext,onPrevious,onGo,queue,valuesLeft,sameSnapshot,blocked,keyboardRoot,headerSlot,menuOpen,detailsOpen,exportOpen,onCloseOverlay,readOnly=false,locked=false,isLockedNow,onOpenSavedCorrection,reviewApi,part,pick:parts,onCellSaved,onCellReload,drafts,order,notice,onKeep,occurrence}:{
  id:string;value:Value;snapshotVersion:number;document:ParsedDocument|null;recordLabel:string;onSaved:(acknowledgement:ReviewAcknowledgement)=>void;onSaveStart:()=>void;onSaveEnd:()=>void;onWholeSaveStart:()=>void;onWholeSaveEnd:(error:string|null)=>void;onWholeSaveDetach:()=>void;onTrackSave:<T>(run:()=>Promise<T>)=>Promise<T>;onSaveError:(message:string)=>void;onClearSaveError:()=>void;onClose:()=>void;
  /** Shared list and one-by-one order. */
  order?:{priority:boolean;onToggle:()=>void};notice?:ReviewMove|null;onKeep?:(reason:string)=>void;
  /** The results shown now hold another version of this value; the open review stays on its own. */
  newer?:boolean;
  /** The live scalar has its first source in a newer snapshot of the same reading. */
  onFirstSource?:()=>void;
  /** Other results than this review's are shown (History): it is read-only (`readOnly`), keeps its draft and can be closed. */
  foreign?:boolean;
  focus:boolean;onNext:()=>void;onPrevious:()=>void;onGo:(key:string)=>void;
  queue:readonly QueueItem[];valuesLeft?:number;sameSnapshot:boolean;blocked:ReadonlySet<string>;readOnly?:boolean;
  /** Temporarily blocks mutations (e.g. while Desktop is flushing or admitting work) without unmounting open drafts. */
  locked?:boolean;isLockedNow?:()=>boolean;
  /** Optional host handler for opening an earlier correction without browser URL navigation. */
  onOpenSavedCorrection?:(correction:SavedCorrectionLink)=>void;
  /** Results-level tracked API wrapper so in-flight whole-value saves survive row unmount. */
  reviewApi:ReviewMachineApi;

  keyboardRoot:RefObject<HTMLDivElement|null>;headerSlot?:HTMLElement|null;
  menuOpen:boolean;detailsOpen:boolean;exportOpen:boolean;onCloseOverlay:(overlay:'menu'|'drawer'|'dialog')=>void;
  projectId:string;sourceDocumentId:string;article:boolean;
  /** The open value's chosen part, whose Evidence the row shows, and its parts to pick from. */
  part?:ValuePart;pick?:PartPick;
  onCellSaved:(receipt:DurableCellReceipt,approvedKey?:string,changedKey?:string)=>void;
  onCellReload:(attempt?:UnconfirmedCellChange)=>Promise<void>;
  /** The value typed for a cell whose save has not succeeded yet: kept through a refused save and the reload of the
   *  saved cells, which opens this review anew. */
  drafts:CellDrafts;
  /** Cycling between repeated occurrences when N >= 2. */
  occurrence?:OccurrenceControl;
  /** Opens this value's history across the document's Extractions. */
}) {
  const api=useDurableApi()
  const [state,send]=useMachine(durableReviewMachine,{input:{extractionId:id,value,snapshotVersion,api:reviewApi}})
  const [editing,setEditing]=useState(false)
  const [savingCell,setSavingCell]=useState(false)
  const [cellError,setCellError]=useState<string|null>(null)
  const scope=draftScope(id,snapshotVersion)
  // The cell whose own editor was opened: it closes when another part is chosen.
  const [editingCell,setEditingCell]=useState<string|null>(()=>parts?.selected&&drafts.has(scope,parts.selected)?parts.selected:null)
  const headingRef=useRef<HTMLHeadingElement>(null)
  const wholeSavingRef=useRef(false)
  const prevMachineErrorRef=useRef<string|null>(null)
  useEffect(()=> {
    if(state.matches('saved')&&state.context.acknowledgement){
      if(wholeSavingRef.current){wholeSavingRef.current=false;onWholeSaveEnd(null)}
      onSaved(state.context.acknowledgement)
    }
  },[state,onSaved,onWholeSaveEnd])
  const wholeSaveActive=state.matches('saving')||state.matches('undoing')||state.matches('saved')
  useEffect(()=> {
    if(wholeSavingRef.current&&!wholeSaveActive){
      wholeSavingRef.current=false
      onWholeSaveEnd(state.context.error??null)
    }
  },[wholeSaveActive,state.context.error,onWholeSaveEnd])
  useEffect(()=> {
    if(prevMachineErrorRef.current&&!state.context.error)onClearSaveError()
    prevMachineErrorRef.current=state.context.error
  },[state.context.error,onClearSaveError])
  useEffect(()=>()=>{
    if(wholeSavingRef.current){
      wholeSavingRef.current=false
      // Detach only the row-level bridge promise; any real saveCorrection promise stays tracked
      // at the DurableResults level until it settles (and surfaces late failures there).
      onWholeSaveDetach()
    }
  },[onWholeSaveDetach])
  // A newer revision read for this value (another view saved it): the review goes on from it. Sent again after each
  // transition, since a save in flight ignores it. Not while the whole value is being edited: that save replaces the
  // whole field, so it keeps the revision its text was typed against and the server refuses it (the compare panel).
  useEffect(()=>{if(state.status==='active'&&!editing&&reviewRevision(value)>reviewRevision(state.context.value))send({type:'rebase',value})},[value,state,send,editing])
  // Open the snapshot that owns the source. An editor or a pending decision keeps its original snapshot.
  useEffect(()=>{
    if(!editing&&state.matches('viewing'))onFirstSource?.()
  },[onFirstSource,editing,state])
  const savePending=savingCell||state.matches('saving')||state.matches('undoing')||state.matches('saved')
  useEffect(()=>{if(!savePending)onSaveEnd()},[savePending,onSaveEnd])
  // A new assessment changes the reason shown in an open detail without replacing its decision or draft.
  const baseRow=durableRailRow({...state.context.value,check:value.check},document,part)
  const queueItem=sameSnapshot?queue.find(item=>item.key===(part?.key??value.id)):undefined
  const row=order?.priority&&queueItem?.early&&!reviewReason(baseRow)?{...baseRow,early:true as const}:baseRow
  const busy=savingCell||state.matches('saving')||state.matches('reloading')||state.matches('undoing')
  const checkLocked=()=>readOnly||locked||Boolean(isLockedNow?.())
  const openCells=sameSnapshot&&!busy&&!readOnly&&!locked&&!editing&&Boolean(row.retained?.reviewable)
  // The picked cell's editor is shown: keep an already-open editor mounted while temporarily `locked` so drafts stay
  // intact, while `saveCell` still refuses submissions until unlocked.
  const cellEditing=sameSnapshot&&!busy&&!readOnly&&!editing&&Boolean(row.retained?.reviewable)&&editingCell!==null&&editingCell===parts?.selected&&Boolean(part&&editable(part))
  const cancelCell=()=>{setEditingCell(null);if(parts?.selected)drafts.drop(scope,parts.selected)}
  useEffect(()=>{if(focus&&!editing&&!cellEditing&&!menuOpen&&!detailsOpen&&!exportOpen)headingRef.current?.focus({preventScroll:true})},[focus,editing,cellEditing,menuOpen,detailsOpen,exportOpen,part?.key])
  // An edit is guidance for the model's later calls by default (`reviewDraft`): the researcher's fix reaches its context.
  const decide=(action:'APPROVED'|'EDITED'|'REJECTED'|'PENDING',edited?:unknown)=> {
    if(busy||checkLocked())return
    wholeSavingRef.current=true
    onSaveStart()
    onWholeSaveStart()
    if(action==='EDITED')send({type:'edit',draft:{...state.context.draft,value:edited}})
    send({type:'save',action})
  }
  const onChoose=(choices:{path:string[];value:unknown}[])=> {
    if(busy||checkLocked())return
    wholeSavingRef.current=true
    onSaveStart()
    onWholeSaveStart()
    send({type:'edit',draft:{...state.context.draft,choices}})
    send({type:'save',action:'APPROVED'})
  }
  const undo=()=>{
    if(busy||checkLocked())return
    wholeSavingRef.current=true
    onSaveStart()
    onWholeSaveStart()
    send({type:'undo'})
  }
  const cells=tableCellReview(state.context.value)
  const canApproveWhole=!cells.wholeValue
  const canUndoWhole=!(cells.wholeValue&&decidedCells(state.context.value).size===cells.paths.length)
  // `approved` approves or undoes the cells; `value` is one cell's edit.
  const reloadCells=async(attempt?:UnconfirmedCellChange):Promise<boolean>=> {
    setSavingCell(true)
    setCellError(null)
    try {await onCellReload(attempt);onClearSaveError();return true}
    catch { return false /* The Results reader owns the retry even if this editor closes. */ }
    finally{setSavingCell(false)}
  }
  const saveCell=(change:CellChange)=> {
    if(!sameSnapshot||busy||checkLocked()||editing||cellError)return Promise.resolve()
    onSaveStart()
    setSavingCell(true)
    const key=change.parts[0]!.key
    const submitted=change.value===undefined?undefined:drafts.token(scope,key)
    return onTrackSave(async()=> {
      try {
        const receipt=await api.saveCell(id,value.id,{snapshotVersion,expectedRevision:reviewRevision(value),
          ...(change.parts.length===1?{path:change.parts[0]!.path}:{paths:change.parts.map(part=>part.path)}),
          ...(change.value===undefined?{approved:change.approved}:{value:change.value})})
        const sameDraft=submitted===drafts.token(scope,key)
        if(submitted!==undefined)drafts.drop(scope,key,submitted)
        if(change.approved!==false&&sameDraft)setEditingCell(null)
        onClearSaveError()
        const changedKey=change.parts.at(-1)?.key
        onCellSaved(receipt,change.approved!==false&&sameDraft?changedKey:undefined,changedKey)
      } catch(error) {
        // A broken connection (including a truncated JSON response) can follow a committed write.
        if(error instanceof TypeError||error instanceof SyntaxError||error instanceof ApiRequestError&&error.status>=500) {
          const synced=await reloadCells({valueId:value.id,expectedRevision:reviewRevision(value),keys:change.parts.map(part=>part.key),approved:change.approved,value:change.value})
          if(!synced)onSaveError('Saved cells could not be synchronized. Reload to check the saved result.')
        }
        else {
          const message=error instanceof Error?error.message:'Unable to update this cell.'
          setCellError(message)
          onSaveError(message)
        }
      } finally {setSavingCell(false)}
    })
  }
  // Choosing another part drops what was typed for the one left: the parent's `onPick` is the one place that does.
  const pick=parts?{...parts,onPick:(key:string|null)=>{setEditingCell(null);parts.onPick(key)},review:{document,open:openCells,wholeApproved:row.kind==='approved',advance:focus,onApproval:(cells:readonly ValuePart[],approved:boolean)=>void saveCell({parts:cells,approved}),
    edit:{active:cellEditing,draft:parts.selected&&drafts.has(scope,parts.selected)?drafts.get(scope,parts.selected):undefined,
      typed:(text:string)=>{if(parts.selected)drafts.set(scope,parts.selected,text)},start:()=>{if(!checkLocked())setEditingCell(parts.selected)},cancel:cancelCell,save:(cell:ValuePart,edited:unknown)=>void saveCell({parts:[cell],value:edited})}}}:undefined
  const common={pick,onChoose,editing,canApproveWhole,canUndoWhole,node:value.node,locked:busy||readOnly||locked,onDecide:decide,onEdit:()=>{if(!checkLocked())setEditing(true)},
    onCancelEdit:()=>setEditing(false),onUndo:undo,onTypedEdit:(edited:unknown)=>decide('EDITED',edited)}
  useEffect(()=> {
    const root=keyboardRoot.current
    if(!focus||readOnly||!root)return
    const keys=(event:KeyboardEvent)=> {
      if(event.defaultPrevented||root.closest('[hidden]')||event.target instanceof HTMLElement&&event.target.closest('input,textarea,select,[contenteditable="true"]'))return
      const key=event.key.toLowerCase()
      const open=part?.reviewable&&(key==='a'||key==='e')
        ? openCells&&(key==='e'?editable(part):!part.approved)
        : row.kind==='to-check'
      const action=keyAction(event,{readable:true,saving:busy||checkLocked(),editing:(editing||cellEditing)&&!exportOpen,dialog:exportOpen,drawer:detailsOpen,menu:menuOpen,
        oneByOne:focus,approvable:part?.reviewable?!part.approved:canApproveWhole&&!row.disagreement&&!row.retained?.fillable,
        canUndo:part?.reviewable?Boolean(part.approved):canUndoWhole&&row.kind!=='to-check'&&row.kind!=='missing',
        current:open?'open':'decided'})
      if(!action)return
      event.preventDefault();event.stopPropagation()
      if(action==='cancel-edit'){setEditing(false);if(cellEditing)cancelCell()}
      else if(action==='close-dialog')onCloseOverlay('dialog')
      else if(action==='close-drawer')onCloseOverlay('drawer')
      else if(action==='close-menu')onCloseOverlay('menu')
      else if(action==='leave')onClose()
      else if(action==='next')onNext()
      else if(action==='previous')onPrevious()
      else if(action==='undo'&&part?.reviewable)void saveCell({parts:[part],approved:false})
      else if(action==='undo')undo()
      else if(action==='edit'&&part?.reviewable)setEditingCell(part.key)
      else if(action==='edit')setEditing(true)
      else if(action==='approve'&&part?.reviewable)void saveCell({parts:[part],approved:true})
      else if((action==='approve'||action==='reject')&&!row.retained?.fillable)decide(action==='approve'?'APPROVED':'REJECTED')
    }
    // The portal and body are disjoint DOM scopes, but share this single key policy.
    const scopes=headerSlot&&!root.contains(headerSlot)?[root,headerSlot]:[root]
    for(const scope of scopes)scope.addEventListener('keydown',keys)
    return()=>{for(const scope of scopes)scope.removeEventListener('keydown',keys)}
  })
  // Linking Evidence to an edit is offered where the edit already has a line (beside Save and Cancel in the list, under
  // the card one by one) and opens only when asked: starting an edit moves nothing.
  const pickerDocument=useMemo(()=>{
    if(!document)return null
    const sources=value.evidence.flatMap(entry=>{
      const p=entry.producer
      if('kind' in p&&p.kind==='box'&&p.boxes_pt?.length)
        return [{evidenceAnchorId:entry.anchorId,valueBoxes:p.boxes_pt.map(([x0,y0,x1,y1])=>({x0,y0,x1,y1}))}]
      return []
    })
    return sources.length?withBoxEvidence(document,sources):document
  },[document,value.evidence])
  const linkEvidence=(className:string)=>editing&&!readOnly&&pickerDocument?<details className={className}>
        <summary className="cursor-pointer truncate text-compact text-ink-muted">Link Evidence (optional)</summary>
        <label className="mt-1 block">Link correction Evidence from this source
          <select disabled={busy||locked} className={`${inputClass} mt-1`} value={state.context.draft.evidence[0]?JSON.stringify([state.context.draft.evidence[0].anchorId,state.context.draft.evidence[0].occurrenceIds[0]]):''} onChange={event=> {
            const selected=event.target.value?JSON.parse(event.target.value) as [string,string]:null
            send({type:'edit',draft:{...state.context.draft,evidence:selected?[{anchorId:selected[0],occurrenceIds:[selected[1]]}]:[]}})
          }}><option value="">No correction Evidence linked</option>{pickerDocument.evidence_index.anchors.flatMap(anchor=>anchor.producer_observations.map(occurrence=><option key={`${anchor.anchor_id}:${occurrence.occurrence_id}`} value={JSON.stringify([anchor.anchor_id,occurrence.occurrence_id])}>Page {occurrence.page_number} · {anchor.anchor_id} · {occurrence.occurrence_id}</option>))}</select>
        </label>
      </details>:null
  return <section aria-label={`Review ${fieldWords(value.node.name)}`} className="space-y-2">
    <div>
      {focus?<ReviewFocus {...common} article={article} current={row} part={part} queue={queue} valuesLeft={valuesLeft} sameSnapshot={sameSnapshot} blocked={blocked} order={order} notice={notice} onKeep={onKeep}
        recordLabel={recordLabel} occurrence={occurrence}
        headingRef={headingRef} onNext={onNext} onPrevious={onPrevious} onGo={onGo}/>
        :<ReviewRow {...common} row={row} selected pinned={false} onSelect={onClose} closable={foreign} occurrence={occurrence} editAside={linkEvidence('min-w-0 flex-1 text-secondary open:flex-none open:basis-full')} canDecide={!busy&&!readOnly&&!locked&&Boolean(row.retained?.reviewable||row.retained?.fillable)}
          saved={readOnly}/>}
      {focus&&linkEvidence('mx-3 mb-2 text-secondary')}
    </div>
    {newer?<p role="status" className="mx-3 text-compact text-stale-ink">A newer version of this value was saved. Close this one and open the value again to review it.</p>
      :foreign&&<p role="status" className="mx-3 text-compact text-stale-ink">This review belongs to results {snapshotVersion}, not the results shown. Open results {snapshotVersion} again to save it, or close it.</p>}
    {value.historicalCorrection&&<p className="mx-3 text-compact">{onOpenSavedCorrection
      ? <button type="button" className={linkClass} onClick={()=>onOpenSavedCorrection(value.historicalCorrection!)}>Open the earlier correction</button>
      : <a className={linkClass} href={savedCorrectionHref(projectId,sourceDocumentId,value.historicalCorrection)}>Open the earlier correction</a>}</p>}
    {cellError&&<div className="mx-3 space-y-2"><p role="alert" className="text-secondary text-danger">{cellError}</p>
      <Button disabled={busy} onClick={()=>void reloadCells()}>Reload saved cells</Button></div>}
    {state.context.error&&<div className="mx-3 space-y-2"><p role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{state.context.error}</p><Button disabled={busy} onClick={()=>send({type:'refresh'})}>Reload saved decision · keep my draft</Button></div>}
    {(state.context.error||state.context.comparing)&&<section aria-label="Compare saved value and draft" className="mx-3 space-y-2 rounded-md border border-line p-3 text-secondary">
      <p className="text-compact text-ink-muted">Save replaces the whole field. Compare the saved value with your draft before retrying. Reinspect reordered arrays and changed shapes.</p>
      <dl className="space-y-1"><dt className="font-semibold">Saved value in this view</dt><dd className="m-0 break-words">{JSON.stringify(row.value)}</dd>
        <dt className="font-semibold">Your whole-value draft</dt><dd className="m-0 break-words">{JSON.stringify(state.context.draft.value)}</dd></dl>
    </section>}
    {busy&&<p role="status" className="mx-3 text-compact text-ink-muted">Saving your decision…</p>}
  </section>
}

type EffectiveConfiguration = {
  models?: Record<string, {key?:string;model:string;provider?:string;baseUrl?:string;adapter?:string;adapterVersion?:number;nativeInfo?:Record<string,unknown>}>
  options?: Record<string,unknown>
  planner?: number
  protocols?: {calls:number;source:string}
}

/** A version migration can update these executable pins; the saved plans keep their historical execution records. */
function StoredMethod({ordinal,method,effective}:{ordinal:number;method:unknown;effective:EffectiveConfiguration|undefined}) {
  return <section aria-label={`Stored settings for input selection ${ordinal}`} className="space-y-2 pt-2">
    <h3 className="m-0 text-secondary font-semibold">Stored selection settings</h3>
    <p className="m-0 text-compact text-ink-muted">An upgrade can migrate these settings. Recorded execution plans below keep the settings saved at the time.</p>
    <p className="m-0 text-compact font-semibold">Stored method</p>
    <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify(method,null,2)}</pre>
    {effective ? <>
      <p className="m-0 text-compact font-semibold">Effective model choices</p>
      <dl className="space-y-1 text-compact">
        {Object.entries(effective.models??{}).map(([role,model])=><div key={role}>
          <dt className="font-semibold">{role==='fields'?'Field extraction':role==='reasoning'?'Reasoning':role}</dt>
          <dd className="m-0 break-words">{[
            model.model,
            model.key?`model key ${model.key}`:model.provider,
            model.adapter?`${model.adapter} adapter version ${model.adapterVersion??''}`.trim():model.baseUrl,
          ].filter(Boolean).join(' · ')}</dd>
          {model.nativeInfo&&<dd className="m-0"><details><summary className="cursor-pointer">Native model protocol and identity</summary>
            <pre className="overflow-x-auto whitespace-pre-wrap break-words">{JSON.stringify(model.nativeInfo,null,2)}</pre>
          </details></dd>}
        </div>)}
      </dl>
      <p className="m-0 text-compact font-semibold">Stored resolved settings</p>
      <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify(effective.options??{},null,2)}</pre>
      {effective.protocols&&<p className="m-0 text-compact text-ink-muted">Planner version {effective.planner??1} · call protocol version {effective.protocols.calls} · source scope {effective.protocols.source}</p>}
      <details><summary className="cursor-pointer text-compact">Stored resolved configuration</summary>
        <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify(effective,null,2)}</pre>
      </details>
    </> : <p className="m-0 text-compact text-ink-muted">Effective method: Not recorded</p>}
  </section>
}

const savedAt=(at:unknown)=>at?new Date(String(at)).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}):null

/** The full history for audit, read once it is opened: each call’s available capture data and every snapshot's
 *  values, which grow with the run (tens of megabytes for a long Catalog). */
function HistoryAudit({id}:{id:string}) {
  const api=useDurableApi()
  const [history,setHistory]=useState<DurableHistory|null>(null),[error,setError]=useState<string|null>(null)
  useEffect(()=> {
    const controller=new AbortController()
    void api.readHistory(id,controller.signal).then(
      summary=>{if(!controller.signal.aborted){setHistory(summary);setError(null)}},
      e=>{if(!controller.signal.aborted)setError(e.message)},
    )
    return()=>controller.abort()
  },[id,api])
  if(!history)return <p role={error?'alert':'status'} className="pt-2 text-compact text-ink-muted [overflow-wrap:anywhere]">{error??'Loading…'}</p>
  return <div className="space-y-3 pt-2">
    {history.selections.map(selection=> {
      const executions=(history.plans??[]).filter(plan=>plan.manifest?.selectionId===selection.id&&plan.manifest.execution)
      return <details key={selection.id}>
      <summary className="cursor-pointer">Input selection {selection.ordinal} · template {selection.schemaRevisionId.slice(0,8)}</summary>
      <StoredMethod ordinal={selection.ordinal} method={selection.method} effective={history.effective?.find(entry=>entry.id===selection.id)?.configuration as EffectiveConfiguration|undefined}/>
      <section aria-label={`Recorded execution plans for input selection ${selection.ordinal}`} className="space-y-2 pt-2">
        <h3 className="m-0 text-secondary font-semibold">Recorded execution plans</h3>
        <p className="m-0 text-compact text-ink-muted">A resumed extraction can have more than one recorded plan. A plan may be saved before any values are produced.</p>
        {executions.length?executions.map(plan=> {
          const execution=plan.manifest.execution,defaults=execution.method?.defaults
          const label=typeof defaults==='number'?`Many-records defaults ${defaults}`:'Recorded execution'
          return <details key={plan.id}>
            <summary className="cursor-pointer text-compact">{label} · generation {plan.generation}</summary>
            <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify({stage:plan.stage,digest:plan.digest,execution},null,2)}</pre>
          </details>
        }):<p className="m-0 text-compact text-ink-muted">Execution record: Not recorded</p>}
      </section>
      <details><summary className="cursor-pointer">Stored template and resolved inputs</summary>
        <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify({schema:selection.schemaTree,resolved:selection.resolved},null,2)}</pre>
      </details>
    </details>})}
    {history.captures?.map(capture=>{
      const stage=capture.descriptor?.stage??'extraction'
      const output=capture.output
      const calls:{ok?:boolean;error?:unknown}[]=Array.isArray(output?.calls)?output.calls:[]
      const loop=!!output?.whitespaceLoop || calls.some(call=>
        call?.ok===false && typeof call.error==='string' && call.error.startsWith('the reply ran into a whitespace loop'))
      const recovery=output?.whitespaceRecovery===true || capture.request?.body?.max_whitespace===16
      const selectionOrdinal=capture.selectionId
        ? (history.selections.find(selection=>selection.id===capture.selectionId)?.ordinal??capture.selectionId.slice(0,8))
        : null
      return <details key={capture.id}>
      <summary className="cursor-pointer">Call · {stage}{selectionOrdinal!==null?` · input selection ${selectionOrdinal}`:''}{capture.feedbackVersion!==undefined?` · decisions ${capture.feedbackVersion}`:''}{recovery?' · whitespace recovery':''}{loop?' · whitespace loop':''}</summary>
      {recovery&&<p className="text-compact text-ink-muted">One extra call with stricter spacing rules. The provider may charge for both calls.</p>}
      {loop&&<p className="text-compact text-ink-muted">The model repeated whitespace between JSON tokens.{output?.inputTokens===null?' Token usage was not reported.':''}</p>}
      <p className="text-compact text-ink-muted">This call keeps its captured guidance even when a correction is later excluded or superseded.</p>
      <p className="text-compact text-ink-muted [overflow-wrap:anywhere]">{capture.outputDigest?'Saved output':'No saved output'} · capture {capture.id}</p>
      <details><summary className="cursor-pointer">{capture.invoked?'Consumed guidance and omitted candidates':'Captured guidance and omitted candidates'}</summary>
        <p className="text-compact text-ink-muted">Omissions are evaluated for this call’s target and budget.</p>
        <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify({examples:capture.request?.examples??[],omissions:capture.request?.omissions??[],budget:capture.request?.budget??null,candidates:capture.candidates??[]},null,2)}</pre>
      </details>
      <details><summary className="cursor-pointer">Recorded request and output details</summary><pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify({descriptor:capture.descriptor??null,inputDigest:capture.inputDigest??null,request:capture.request??null,outputDigest:capture.outputDigest??null,output:capture.output??null},null,2)}</pre></details>
    </details>})}
    {history.snapshots.map(snapshot=><details key={snapshot.id}>
      <summary className="cursor-pointer">Saved result snapshot {snapshot.version} · values and lineage</summary>
      {snapshot.coverage?.diagnostics?.execution&&<details>
        <summary className="cursor-pointer text-compact">Execution recorded at publication</summary>
        <p className="m-0 text-compact text-ink-muted">Retained values can come from earlier executions; their lineage is listed below.</p>
        <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify({execution:snapshot.coverage.diagnostics.execution,execution_sha256:snapshot.coverage.diagnostics.execution_sha256},null,2)}</pre>
      </details>}
      <pre className="overflow-x-auto whitespace-pre-wrap break-words text-compact">{JSON.stringify(snapshot.values.map((v:Value)=>({field:v.node.name,schema:v.schemaRevisionId,selection:v.selectionId,modelValue:v.modelValue,disagreement:v.disagreement,lineage:v.lineage})),null,2)}</pre>
    </details>)}
  </div>
}

/** This Extraction's history in plain words: its inputs and finalized reviews; its intermediate results and the exact
 *  producing inputs and calls stay one disclosure away for audit. */
/** `current` is the shown snapshot: an intermediate row is it only with the live decisions (`live`), a finalized review
 *  only when it is the shown pair (`review`). */
function History({id,projectId,shown,current,live,review,onSnapshot,onCompare}:{id:string;projectId:string|null;shown:boolean;current:number;live:boolean;review:string|null;onSnapshot:(version:number,feedbackVersion?:number)=>void;onCompare?:(snapshotVersion:number,feedbackVersion?:number)=>void}) {
  const api=useDurableApi()
  const [history,setHistory]=useState<DurableHistorySummary|null>(null),[error,setError]=useState<string|null>(null),[open,setOpen]=useState(true)
  const [audit,setAudit]=useState(false)
  // R25-8 + R26-9 + R27-6: Track visibility transitions AND cross-tab schema-sync (`deleted` / `focus`)
  // notifications while History is visible and expanded so returning from another tab where an abandoned
  // template was deleted immediately refreshes the summary and any open audit view.
  const [syncGeneration,setSyncGeneration]=useState(0)
  const [auditGeneration,setAuditGeneration]=useState(0)
  const [wasShown,setWasShown]=useState(shown)
  const requestTokenRef=useRef(0)
  const activeRequestRef=useRef<{controller:AbortController;token:number}|null>(null)
  if(shown!==wasShown){
    setWasShown(shown)
    if(shown){
      setHistory(null)
      setError(null)
      setAuditGeneration(n=>n+1)
    }
  }
  useEffect(()=> {
    if(!shown||!open||!projectId||!api.subscribeSchemaSync)return
    return api.subscribeSchemaSync(projectId,event=>{
      if(event.kind==='deleted'||event.kind==='focus'){
        // R29-9: Abort any in-flight summary read and advance the request token synchronously
        // before React commits passive effect cleanup so a stale response cannot restore deleted drafts.
        requestTokenRef.current+=1
        activeRequestRef.current?.controller.abort()
        activeRequestRef.current=null
        setHistory(null)
        setError(null)
        setSyncGeneration(n=>n+1)
        setAuditGeneration(n=>n+1)
      }
    })
  },[shown,open,projectId,api])
  // The saved versions are read whenever the tab is shown and open (or refreshed by schema sync);
  // an in-flight read is aborted on hide and refreshed on reopen so deleted abandoned drafts never remain stale.
  useEffect(()=> {
    if(!shown||!open)return
    const controller=new AbortController()
    const token=++requestTokenRef.current
    activeRequestRef.current={controller,token}
    void api.readHistorySummary(id,controller.signal).then(
      summary=>{if(!controller.signal.aborted&&requestTokenRef.current===token){setHistory(summary);setError(null)}},
      e=>{if(!controller.signal.aborted&&requestTokenRef.current===token){setHistory(null);setError(e.message)}},
    )
    return()=>{
      controller.abort()
      if(activeRequestRef.current?.token===token)activeRequestRef.current=null
    }
  },[id,shown,open,syncGeneration,api])
  return <details open={open} className="rounded-md border border-line bg-surface p-3" onToggle={event=>{const next=event.currentTarget.open;if(next&&!open){requestTokenRef.current+=1;activeRequestRef.current?.controller.abort();activeRequestRef.current=null;setHistory(null);setError(null);setAuditGeneration(n=>n+1)}setOpen(next)}}>
    <summary className="cursor-pointer text-secondary font-semibold">This extraction</summary>
    {error&&<p role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{error}</p>}
    {history&&<div className="space-y-3 pt-2 text-secondary">
      {history.finalizations.length>0&&<section aria-label="Finalized reviews"><h3 className="m-0 text-compact font-semibold">Finalized reviews</h3>
        <ul className="m-0 list-none space-y-1 p-0">{[...history.finalizations].reverse().map(finalization=><li key={finalization.id} className="flex items-center justify-between gap-2">
          <span aria-current={finalization.id===review||undefined} className={finalization.id===review?'font-semibold':undefined}>Results {finalization.snapshotVersion}<span className="font-normal text-ink-muted">{savedAt(finalization.createdAt)&&` · ${savedAt(finalization.createdAt)}`}{finalization.id===review&&' · shown'}</span></span>
          <div className="flex shrink-0 items-center gap-1.5">
            {onCompare && <Button aria-label={`Compare finalized review of results ${finalization.snapshotVersion}`} onClick={()=>onCompare(finalization.snapshotVersion,finalization.feedbackVersion)}>Compare</Button>}
            <Button aria-label={`Open finalized review of results ${finalization.snapshotVersion}`} onClick={()=>onSnapshot(finalization.snapshotVersion,finalization.feedbackVersion)}>Open</Button>
          </div>
        </li>)}</ul></section>}
      {history.selections.length>0&&<section aria-label="Inputs"><h3 className="m-0 text-compact font-semibold">Template and model used</h3>
        <ul className="m-0 list-none space-y-1 p-0">{(()=>{
          const ordered=[...history.selections].sort((a,b)=>a.ordinal-b.ordinal)
          return [...ordered].reverse().map((selection,revIndex)=> {
            const effective=history.effective?.find(entry=>entry.id===selection.id)?.configuration as EffectiveConfiguration|undefined
            // R24-10: Compare against the preceding surviving selection in ordinal order rather than
            // `ordinal - 1` so deleting an abandoned draft selection never drops the template-changed marker.
            const previous=ordered[ordered.length-2-revIndex]
            const producingSchema=history.schemaRevisions?.find(revision=>revision.schemaRevisionId===selection.schemaRevisionId)
            return <li key={selection.id} className="[overflow-wrap:anywhere]">
              {selection.ordinal===1?'First inputs':`Changed inputs (version ${selection.ordinal})`}
              <span className="text-ink-muted">{savedAt(selection.createdAt)&&` · ${savedAt(selection.createdAt)}`} · {effective?.models?`model ${(effective.models.fields??Object.values(effective.models)[0])?.model??'not recorded'}`:'model not recorded yet'}{previous&&previous.schemaRevisionId!==selection.schemaRevisionId?' · template changed':''}{producingSchema&&` · ${resultSchemaLabel(producingSchema)}`}</span>
            </li>
          })
        })()}</ul></section>}
      {/* The run's intermediate saves: for audit, one disclosure away; Results shows the latest. */}
      {history.snapshots.length>0&&<details><summary className="cursor-pointer text-compact text-ink-muted">Intermediate results ({history.snapshots.length})</summary>
        <p className="m-0 mt-1 text-compact text-ink-muted">Saved while the run went on. Opening one shows it in Results.</p>
        <ul className="m-0 mt-1 list-none space-y-1 p-0">{[...history.snapshots].reverse().map(snapshot=><li key={snapshot.id} aria-current={live&&snapshot.version===current||undefined} className="flex items-center justify-between gap-2">
          <span className={live&&snapshot.version===current?'font-semibold':undefined}>Results {snapshot.version} <span className="font-normal text-ink-muted">· {snapshot.valueCount} {snapshot.valueCount===1?'value':'values'}{live&&snapshot.version===current&&' · shown'}</span></span>
          <div className="flex shrink-0 items-center gap-1.5">
            {onCompare && snapshot.version!==current && <Button aria-label={`Compare results ${snapshot.version} with shown`} onClick={()=>onCompare(snapshot.version)}>Compare</Button>}
            <Button aria-label={`Open results ${snapshot.version}`} onClick={()=>onSnapshot(snapshot.version)}>Open</Button>
          </div>
        </li>)}</ul>
      </details>}
      {/* R26-8: Track both open and close states and mount HistoryAudit strictly while History is visible and expanded. */}
      <details open={audit} onToggle={event=>setAudit(event.currentTarget.open)}><summary className="cursor-pointer text-compact text-ink-muted">Technical details (for audit)</summary>
        {shown&&open&&audit&&<HistoryAudit key={auditGeneration} id={id}/>}
      </details>
    </div>}
  </details>
}

/** Whether the results shown hold the same version of a value as the open review's. */
/** A Value Disagreement's readings at each place, in no particular order, as a decision binds to them. */
const readings=(value:Value)=>value.disagreement?.map(d=>JSON.stringify([d.path,d.alternatives.map(a=>JSON.stringify(a.value)).sort()])).sort()
const sameValue=(a:Value,b:Value)=>a.selectionId===b.selectionId&&JSON.stringify(a.modelValue)===JSON.stringify(b.modelValue)
  &&JSON.stringify(readings(a))===JSON.stringify(readings(b))

/** Durable live review in the results rail: the latest saved values while the run
 * goes on, each record as it is read, and the researcher's decisions on them. An edit is guidance for the model's
 * later calls. Pause, Resume and Stop are the workspace's run button's (App). */
export function DurableResults({attempt,reader,connectionShown=false,initialCut=null,drafts,document:currentDocument,documentRevisionId,currentSchema,onSchema,controlled=true,sourceDocumentName,onEvidence,readOnly=false,locked=false,onRegisterFlush,onOpenSavedCorrection,selection,menuItems,failureHelp,onPinnedDocument,onReviewProgress,onReviewFinalized,railOpen=true,historySlot,headerSlot,historyShown=false,onShowResults,onShowHistory,onOpenLatest=null,onValueHistory,onCompare,projectContextId,extractionSchemaId,nextReview=null,proposed=null,onDisplayedCut}:{attempt:ExtractionAttempt|null;
  /** The workspace's reader of `attempt`: its state and latest results; null until the workspace has made it. */
  reader:DurableReader|null;
  /** The rail's banner already reports this reader's connection. */
  connectionShown?:boolean;
  /** The explicit result/decision cut this view opens on, e.g. a finalized
   * review or a saved-correction link; null follows the latest saved results. */
  initialCut?:SavedReviewCut|null;
  /** The text typed for cells and not saved yet: the rail's, so it outlives this view (keyed there by review cut). */
  drafts:CellDrafts;document:ParsedDocument|null;documentRevisionId?:string;currentSchema:CurrentResultSchema|null;
  onSchema?:()=>void;controlled?:boolean;
  /** Names the export file; falls back to the pinned source's own name, then the Extraction's id. */
  sourceDocumentName?:string;onEvidence:(id:string,occurrenceIds?:readonly string[],link?:EvidenceLink)=>void;readOnly?:boolean;
  /** Temporarily blocks mutations (whole-value, cell, finalize, Change inputs) without unmounting open drafts. */
  locked?:boolean;
  /** Registers a flush/lock handle so hosts (e.g. Desktop quit/navigation guards) can await in-flight saves. */
  onRegisterFlush?:(handle:DurableResultsFlushHandle|null)=>void;
  /** Optional host handler for opening an earlier correction without browser URL navigation. */
  onOpenSavedCorrection?:(correction:SavedCorrectionLink)=>void;
  /** The workspace's channel: requests to select a value come in; this view's marks and one-by-one's dimming go out. */
  selection:SelectionChannel;menuItems?:readonly MenuItem[];
  failureHelp?:{code:string;summary:string;detail:string}
  onPinnedDocument?:(id:string,source:PinnedExtractionSource|null)=>void;
  onReviewProgress?:(progress:DurableReviewProgress|null)=>void;
  onReviewFinalized?:()=>void;
  /** The rail is expanded. Collapsed, Results starts no read of the latest values and one-by-one follows nothing; the
   *  rail drops the rest of its document navigation. */
  railOpen?:boolean;
  /** The History tab's body: guidance and saved versions render there, not in Results. */
  historySlot?:HTMLElement|null;headerSlot?:HTMLElement|null;historyShown?:boolean;onShowResults?:(read:Promise<unknown>)=>void;onShowHistory?:()=>void;
  /** Set while this is not the document's latest Extraction: the status line says so and opens the latest. */
  onOpenLatest?:(()=>void)|null;
  /** Opens one value's history, followed from this Extraction. */
  onValueHistory?:(extractionId:string,valueId:string,name:string)=>void;
  /** Opens comparison mode for runs, snapshots, or template revisions. */
  onCompare?:(request:CompareOpenRequest)=>void;
  projectContextId?:string;
  extractionSchemaId?:string|null;
  /** The next document waiting for review: once every value here is checked, saving the review may go on to it. */
  nextReview?:{name:string;open:()=>void}|null;
  /** The changes the chat proposes to an Extraction's values, by value id, until saved or discarded (ADR 0035);
   *  `key` is the proposal's own. */
  proposed?:{key:number;extractionId:string;snapshotVersion?:number;changes:ReadonlyMap<string,ProposedChange>}|null;
  /** Reports the exact snapshot and read-only state currently displayed in Results (including local History cuts). */
  onDisplayedCut?:(displayed:{extractionId:string;snapshotVersion:number;feedbackVersion:number;readOnly:boolean;historical?:boolean;pinnedCut?:boolean}|null)=>void;
}) {
  const api=useDurableApi()
  const isTransientReadError=api.isTransientReadError??transientReadError
  const [imperativeLocked,setImperativeLocked]=useState(false)
  const propLockedRef=useRef(locked)
  const imperativeLockedRef=useRef(false)
  useLayoutEffect(()=>{propLockedRef.current=locked},[locked])
  const isLockedNow=useCallback(()=>propLockedRef.current||imperativeLockedRef.current,[])
  const effectiveLocked=locked||imperativeLocked
  const flushStateRef=useRef<{
    inFlight:Set<Promise<unknown>>
    wholeSave:{promise:Promise<void>;resolve:()=>void}|null
    lastError:string|null
  }>({inFlight:new Set(),wholeSave:null,lastError:null})
  const onWholeSaveStart=useCallback(()=>{
    flushStateRef.current.lastError=null
    if(!flushStateRef.current.wholeSave){
      let resolve!:()=>void
      const promise=new Promise<void>(r=>{resolve=r})
      flushStateRef.current.wholeSave={promise,resolve}
      flushStateRef.current.inFlight.add(promise)
    }
  },[])
  const onWholeSaveEnd=useCallback((saveError:string|null)=>{
    flushStateRef.current.lastError=saveError
    const active=flushStateRef.current.wholeSave
    if(active){
      flushStateRef.current.wholeSave=null
      flushStateRef.current.inFlight.delete(active.promise)
      active.resolve()
    }
  },[])
  const onWholeSaveDetach=useCallback(()=>{
    const active=flushStateRef.current.wholeSave
    if(active){
      flushStateRef.current.wholeSave=null
      flushStateRef.current.inFlight.delete(active.promise)
      active.resolve()
    }
  },[])
  const setFlushError=useCallback((message:string)=>{
    flushStateRef.current.lastError=message
  },[])
  const clearFlushError=useCallback(()=>{
    if(flushStateRef.current.inFlight.size===0){
      flushStateRef.current.lastError=null
    }
  },[])
  const trackSave=useCallback(<T,>(run:()=>Promise<T>):Promise<T>=>{
    flushStateRef.current.lastError=null
    const tracked=run().finally(()=>{
      flushStateRef.current.inFlight.delete(tracked)
    })
    flushStateRef.current.inFlight.add(tracked)
    return tracked
  },[])
  const mountedRef=useRef(true)
  useEffect(()=>{
    mountedRef.current=true
    return()=>{mountedRef.current=false}
  },[])
  const openReviewValueIdRef=useRef<string|null>(null)
  const readerRef=useRef(reader)
  useLayoutEffect(()=>{readerRef.current=reader},[reader])
  const flushReview=useCallback(async()=>{
    while(flushStateRef.current.inFlight.size>0){
      await Promise.allSettled([...flushStateRef.current.inFlight])
    }
    if(flushStateRef.current.lastError!==null){
      throw new Error(flushStateRef.current.lastError)
    }
  },[])
  const hasPendingReview=useCallback(
    ()=>flushStateRef.current.inFlight.size>0||flushStateRef.current.lastError!==null,
    [],
  )
  const setReviewLocked=useCallback((next:boolean)=>{
    imperativeLockedRef.current=next
    setImperativeLocked(next)
  },[])
  useEffect(()=>{
    onRegisterFlush?.({flush:flushReview,hasPending:hasPendingReview,setLocked:setReviewLocked})
    return()=>onRegisterFlush?.(null)
  },[onRegisterFlush,flushReview,hasPendingReview,setReviewLocked])
  const id=attempt?.extractionId
  const article=attempt?.strategy==='ARTICLE'
  const keyboardRoot=useRef<HTMLDivElement>(null)
  const resultsContainer=useRef<HTMLDivElement>(null)
  const pendingReveal=useRef<string|null>(null)
  const [passageKeys,setPassageKeys]=useState<readonly string[]>([])
  const reading=useDurableReading(reader),state=reading?.state,latestPage=reading?.latestPage??null
  const request=useSyncExternalStore(selection.subscribe,()=>selection.snapshot().request)
  const [error,setError]=useState<string|null>(null),[busy,setBusy]=useState(false)
  const [errorsBefore,setErrorsBefore]=useState(state)
  // A stopped reader reads again only when asked, so it is shown first, with its Reconnect; the rail's banner does this
  // for the latest one.
  const failed=!connectionShown&&reading?.connection==='failed'
  const shownError=(failed?reading?.error:null)??error??reading?.pageError??(connectionShown?null:reading?.error)??null
  const reconnect=failed?<Button onClick={()=>void reader?.refresh()}>Reconnect</Button>:null
  const [exportState,setExportState]=useState<
    {status:'pending';format:ExportFormat}|{status:'started'}|{status:'failed';message:string}|null
  >(null)
  const [exportOpen,setExportOpen]=useState(false)
  const exportRequest=useRef<AbortController|null>(null)
  const menuButton=useRef<HTMLButtonElement>(null)
  useEffect(()=>()=>{exportRequest.current?.abort()},[])
  const [pinnedDocument,setPinnedDocument]=useState<{revision:string;document:ParsedDocument}|null>(null)
  const document=state&&state.sourceRevisionId!==documentRevisionId
    ? pinnedDocument?.revision===state.sourceRevisionId?pinnedDocument.document:null : currentDocument
  const sourceRevisionId=state?.sourceRevisionId
  useEffect(()=> {
    if(!id||!sourceRevisionId||sourceRevisionId===documentRevisionId)return
    const controller=new AbortController(),revision=sourceRevisionId
    void api.readSource(id,controller.signal).then(source=> {
      if(controller.signal.aborted)return
      const document=decodeParsedDocument(source.document)
      setPinnedDocument({revision,document});onPinnedDocument?.(id,{...source,document})
    }).catch(error=>{if(!controller.signal.aborted)setError(error.message)})
    return()=>{controller.abort();onPinnedDocument?.(id,null)}
  },[id,sourceRevisionId,documentRevisionId,onPinnedDocument,api])
  // While the inputs editor is open: the version of the editing acknowledgement that opened it, which fences its Save.
  const [editing,setEditing]=useState<number|null>(null)
  const [reprocess,setReprocess]=useState<Set<string>>(()=>new Set()),[notice,setNotice]=useState<string|null>(null)
  const pendingSelectionId=state?.pendingSelection?.id??null
  const requiresCleanRestart=Boolean(
    state?.requiresCleanRestart
    || (state?.pendingSelection as {requiresCleanRestart?:boolean}|null|undefined)?.requiresCleanRestart,
  )
  const [reprocessOwner,setReprocessOwner]=useState<string|null>(pendingSelectionId)
  if(reprocessOwner!==pendingSelectionId||(requiresCleanRestart&&reprocess.size>0)){
    if(reprocessOwner!==pendingSelectionId)setReprocessOwner(pendingSelectionId)
    if(reprocess.size>0)setReprocess(new Set())
  }
  const [filter,setFilter]=useState<ValueFilter>('all')
  const [focus,setFocus]=useState(false),[detailsOpen,setDetailsOpen]=useState(false),[menuOpen,setMenuOpen]=useState(false)
  const [toggledRecords,setToggledRecords]=useState<ReadonlyMap<string,boolean>>(()=>new Map())
  const selectedGeneration=useRef(0)
  const readGenerations=useRef({snapshot:0})
  const selectionFromMark=useRef<string|null>(null)
  const linkedCut=useRef(initialCut)
  // The view follows the latest saved results, so values and their Evidence appear while the run goes on. Only an
  // explicitly opened cut (a finalized review, a saved-correction link, History's "Open") stays put.
  const [results,dispatch]=useReducer(resultsReducer,initialCut,initialResults)
  const {page,historical,pending,settled:observed,blocked,confirmed,review}=useMemo(()=>resultsView(results,latestPage),[results,latestPage])
  useLayoutEffect(()=>{openReviewValueIdRef.current=review?.value.id??null},[review?.value.id])
  const reviewApi=useMemo<ReviewMachineApi>(()=>({
    readValue:api.readValue,
    readHistory:api.readHistory,
    saveCorrection:(extractionId,valueId,body)=>trackSave(async()=>{
      try {
        const receipt=await api.saveCorrection(extractionId,valueId,body)
        flushStateRef.current.lastError=null
        if(mountedRef.current&&openReviewValueIdRef.current!==valueId){
          void readerRef.current?.refresh()
        }
        return receipt
      } catch(cause) {
        const message=cause instanceof Error?cause.message:'Unable to save. Your draft is still here.'
        flushStateRef.current.lastError=message
        if(mountedRef.current&&openReviewValueIdRef.current!==valueId){
          setError(message)
        }
        throw cause
      }
    }),
  }),[api,trackSave])
  const displayedExtractionId=id??null
  const displayedSnapshotVersion=page?.snapshotVersion??null
  const displayedFeedbackVersion=page?.feedbackVersion??null
  const displayedReadOnly=readOnly||historical
  const displayedPinnedCut=results.cut!==null
  const onDisplayedCutRef=useRef(onDisplayedCut)
  useLayoutEffect(()=>{onDisplayedCutRef.current=onDisplayedCut},[onDisplayedCut])
  useEffect(()=>{
    if(!onDisplayedCut)return
    if(!displayedExtractionId||displayedSnapshotVersion===null||displayedFeedbackVersion===null){
      onDisplayedCut(null)
      return
    }
    onDisplayedCut({
      extractionId:displayedExtractionId,
      snapshotVersion:displayedSnapshotVersion,
      feedbackVersion:displayedFeedbackVersion,
      readOnly:displayedReadOnly,
      historical,
      pinnedCut:displayedPinnedCut,
    })
  },[onDisplayedCut,displayedExtractionId,displayedSnapshotVersion,displayedFeedbackVersion,displayedReadOnly,historical,displayedPinnedCut])
  useEffect(()=>()=>{onDisplayedCutRef.current?.(null)},[])
  const producingIds=useMemo(()=>page?[...new Set(page.values.filter(v=>isProducingValue(v)).map(v=>v.schemaRevisionId))]:[],[page])
  const mismatchRevIds=useMemo(()=>{
    if(!currentSchema||!page)return [] as string[]
    const list=producingIds.filter(revId=>revId!==currentSchema.schemaRevisionId)
    if(list.length===0&&producingIds.length===0&&page.schemaRevisionId&&page.schemaRevisionId!==currentSchema.schemaRevisionId){
      return [page.schemaRevisionId]
    }
    return list
  },[currentSchema,page,producingIds])
  const firstMismatchRevId=mismatchRevIds[0]??null
  const diffProjectId=projectContextId??state?.projectId??null
  const familyIdForRevision=useCallback((revId:string)=>{
    const meta=page?.schemaRevisions?.find(r=>r.schemaRevisionId===revId)??state?.schemaRevisions?.find(r=>r.schemaRevisionId===revId)
    return meta?.extractionSchemaId??currentSchema?.extractionSchemaId??extractionSchemaId??null
  },[page?.schemaRevisions,state?.schemaRevisions,currentSchema?.extractionSchemaId,extractionSchemaId])
  const diffSchemaFamilyId=firstMismatchRevId?familyIdForRevision(firstMismatchRevId):(currentSchema?.extractionSchemaId??extractionSchemaId??null)
  const loadSchemaRevision=useMemo(
    ()=>diffProjectId
      ? (revisionId:string,signal?:AbortSignal)=>{
          const family=familyIdForRevision(revisionId)
          if(!family)return Promise.reject(new Error('Schema family unavailable.'))
          return api.getSchemaRevision(diffProjectId,family,revisionId,signal)
        }
      : undefined,
    [api,diffProjectId,familyIdForRevision],
  )
  const schemaRevisionDiff=useSchemaRevisionDiff({
    projectContextId:diffProjectId,
    extractionSchemaId:diffSchemaFamilyId,
    fromRevisionId:firstMismatchRevId,
    toRevisionId:currentSchema?.schemaRevisionId??null,
    currentRevision:currentSchema,
    loadRevision:loadSchemaRevision,
  })
  const extraMismatchKey=mismatchRevIds.length>1&&currentSchema?`${diffProjectId ?? ''}|${currentSchema.schemaRevisionId}|${mismatchRevIds.slice(1).join(',')}`:null
  const [extraMismatchState,setExtraMismatchState]=useState<{
    key:string
    allSame:boolean|null
    differingRevId:string|null
    differingDiff:SchemaRevisionDiff|null
  }|null>(null)
  useEffect(()=>{
    if(!extraMismatchKey||!diffProjectId||!currentSchema||!loadSchemaRevision)return
    const controller=new AbortController()
    const targetRevDef=currentSchema.definition
      ? { recordDescription: currentSchema.definition.recordDescription, recordScope: currentSchema.recordScope??null, schemaNodes: currentSchema.definition.schemaNodes }
      : null
    const extraIds=mismatchRevIds.slice(1)
    void Promise.all([
      targetRevDef?Promise.resolve(targetRevDef):loadSchemaRevision(currentSchema.schemaRevisionId,controller.signal).catch(()=>null),
      ...extraIds.map(revId=>loadSchemaRevision(revId,controller.signal).catch(()=>null)),
    ]).then(([toDef,...fromDefs])=>{
      if(controller.signal.aborted)return
      if(!toDef){
        setExtraMismatchState({key:extraMismatchKey,allSame:null,differingRevId:null,differingDiff:null})
        return
      }
      // R7-7 + R8-1: Evaluate all successfully resolved producers so a transient error on R3
      // never discards a confirmed semantic difference on R2. Return allSame=null only when
      // no difference is confirmed and at least one producer remains unresolved.
      let differingRevId:string|null=null
      let differingDiff:SchemaRevisionDiff|null=null
      let anyUnresolved=false
      for(let i=0;i<extraIds.length;i+=1){
        const fromDef=fromDefs[i]
        if(!fromDef){
          anyUnresolved=true
          continue
        }
        const computed=diffSchemaRevisions(fromDef,toDef)
        if(!computed.sameSemanticDefinition){
          if(!differingRevId){
            differingRevId=extraIds[i]!
            differingDiff=computed
          }
        }
      }
      const allSame=differingRevId?false:anyUnresolved?null:true
      setExtraMismatchState({key:extraMismatchKey,allSame,differingRevId,differingDiff})
    })
    return ()=>controller.abort()
  },[extraMismatchKey,diffProjectId,currentSchema,loadSchemaRevision,mismatchRevIds])
  const activeExtraMismatch=extraMismatchState?.key===extraMismatchKey?extraMismatchState:null
  const allProducersSameDefinition:boolean|null=useMemo(()=>{
    const firstSame=schemaRevisionDiff.diff?.sameSemanticDefinition??null
    if(mismatchRevIds.length<=1)return firstSame
    if(firstSame===false)return false
    const extraSame=activeExtraMismatch?activeExtraMismatch.allSame:null
    if(extraSame===false)return false
    if(firstSame===true&&extraSame===true)return true
    return null
  },[schemaRevisionDiff.diff?.sameSemanticDefinition,mismatchRevIds.length,activeExtraMismatch])
  const noticeDiffRevId=
    schemaRevisionDiff.diff?.sameSemanticDefinition===false
      ? firstMismatchRevId
      : activeExtraMismatch?.differingRevId??firstMismatchRevId
  const noticeSchemaDiff=
    schemaRevisionDiff.diff?.sameSemanticDefinition===false
      ? schemaRevisionDiff.diff
      : activeExtraMismatch?.differingDiff??schemaRevisionDiff.diff
  const syncMessage=!historical&&page?reading?.cellReads?.get(page.snapshotVersion)?.message:null
  const awaitingCellRead=!historical&&Boolean(page&&page.feedbackVersion<(reading?.cellFeedbackFloor??0))
  const pinned=results.cut!==null
  // History reads its own cut. Defer the live page it displaced until it is shown again.
  const wantLatest=railOpen&&(!pinned||!latestPage)
  useEffect(()=>wantLatest?reader?.wantPages():undefined,[reader,wantLatest])
  // The last value to check checked here, the document not marked reviewed: a dialog asks to mark it (and go on to the
  // next document), once each time. Opened with nothing left to check, the header's Mark as reviewed is the way.
  const toCheckNow=page&&reviewState(page)!=='reviewed'&&page.total>0?page.reviewCounts.toCheck:null
  const [checkedBefore,setCheckedBefore]=useState({id,toCheck:toCheckNow})
  const [askSave,setAskSave]=useState(false)
  if(checkedBefore.id!==id||checkedBefore.toCheck!==toCheckNow){
    setCheckedBefore({id,toCheck:toCheckNow})
    if(checkedBefore.id===id&&(checkedBefore.toCheck??0)>0&&toCheckNow===0&&!readOnly&&!historical)setAskSave(true)
    else if(toCheckNow!==0&&askSave)setAskSave(false)
  }
  // Every accepted state clears the view's command, snapshot and value errors, as every accepted read did; an opened
  // cut that could not be read stays said until it is.
  if(errorsBefore!==state){setErrorsBefore(state);if(page)setError(null)}
  // An Article is one record: while its run is active it stands as being read, in the card a Catalog's records have.
  const articleRead=article&&Boolean(state&&ACTIVE.has(state.status))
  const progress=useMemo<RunProgress|null>(()=>state?{records:state.records??(articleRead?[{ordinal:0,page:null}]:null),
    reading:new Set(articleRead?[0]:state.status==='RUNNING'?state.reading:[]),
    preview:(state.fieldPreview??[]).map(each=>articleRead?{...each,record:0}:each),
    fields:(state.selection?.schemaTree?.schemaNodes??[]).filter((node:{valueSource?:unknown})=>!node.valueSource).map((node:{name:string})=>node.name),
    startPage:state.selection?.resolved?.startPage??null}:null,[state,articleRead])
  // Top-level fields in schema order: the order the rail shows them in, and the names of their colours.
  const fieldOrder=useMemo(()=>(state?.selection?.schemaTree?.schemaNodes??[]).map((node:{name:string})=>node.name),[state?.selection?.schemaTree?.schemaNodes])
  const extracted=useMemo(()=>page?durableRailModel(page,document,pinned?null:progress,fieldOrder):null,[page,document,progress,pinned,fieldOrder])
  const reviewKey=review&&id?`${id}:${review.value.id}:${review.version}:${review.feedbackVersion}`:null
  const [savingReview,setSavingReview]=useState<{key:string;settled:ReadonlySet<string>}|null>(null)
  const saving=savingReview!==null&&savingReview.key===reviewKey
  // `readDurable` publishes a newer `state` before `readValues` finishes. When a running Extraction settles,
  // hold off starting active learning until `latestPage` catches up so stale `to-check` rows from the active run
  // are never recorded as `open` and then earned when the settled page arrives.
  const pageBehindState=!pinned&&Boolean(state&&latestPage&&(
    latestPage.snapshotVersion<state.snapshotVersion
    ||(latestPage.snapshotVersion===state.snapshotVersion&&(latestPage.feedbackVersion<state.feedbackVersion
      ||(latestPage.assessmentVersion??0)<(state.assessmentVersion??0)
      ||(state.latestFinalization!==undefined&&(latestPage.finalization?.id??latestPage.review?.id??null)!==(state.latestFinalization?.id??null))))
  ))
  const pinnedBehindHead=pinned&&!historical&&Boolean(page&&page.feedbackVersion<(state?.feedbackVersion??0))
  const settled=observed&&!syncMessage&&!awaitingCellRead&&!pageBehindState&&!pinnedBehindHead
  const livePage=!pinned
  const learning=useReviewLearning(
    extracted,
    livePage&&!readOnly&&Boolean(state)&&!ACTIVE.has(state!.status),
    (Boolean(review)&&(!focus||saving))||pageBehindState,
    livePage,confirmed,
  )
  const onSaveEnd=useCallback(()=>{setSavingReview(previous=>previous?.key===reviewKey?null:previous)},[reviewKey])
  const onSaveStart=()=>{if(reviewKey)setSavingReview(previous=>previous?.key===reviewKey?previous:{key:reviewKey,settled:learning.settled})}
  const model=learning.model
  // The export's fields are the shown values' own producing fields, never today's schema reinterpreting them.
  const exportFields=useMemo(()=>page?durableSchemaNodes(page.values,state?.selection?.schemaTree?.schemaNodes):[],[page,state?.selection?.schemaTree?.schemaNodes])
  // Records open as a run reads them; a settled Extraction opens only its first record with a value to check, chosen
  // once so a decision doesn't close it. The record holding the reviewed value always opens.
  const [opening,setOpening]=useState<{live:boolean;first:string|undefined}|null>(null)
  if(model&&state&&!opening){
    const ordered=ACTIVE.has(state.status)?model.records:[...model.records].sort((first,second)=>first.index-second.index)
    setOpening({live:ACTIVE.has(state.status),first:ordered.find(record=>record.toCheck>0)?.key})
  }
  // A resumed or retried run reads again: its records open as they are read, and stay open once it settles.
  else if(opening&&!opening.live&&state&&ACTIVE.has(state.status))setOpening({...opening,live:true})
  const reviewedRecord=review?.value.recordId
  // The run's record blocks on the source: the closed records of its saved plan and, while discovery still looks, the
  // previews no closed record covers. The plan keeps them visible until the run settles (also after reload); a poll
  // that says the same publishes nothing new.
  const blocksKey=useMemo(()=>JSON.stringify(!pinned&&state&&ACTIVE.has(state.status)?recordBlocks(state):[]),[pinned,state])
  const blocks=useMemo(()=>JSON.parse(blocksKey) as RecordBlock[],[blocksKey])
  const displayed=useMemo(()=>page?(review?[...page.values.filter(value=>value.id!==review.value.id),review.value]:page.values):[],[page,review])
  const previewing=!pinned&&Boolean(state&&ACTIVE.has(state.status))
  const matchPreviews=useMemo(()=>previewing&&document?provisionalMarks(document):null,[previewing,document])
  const previews=useMemo(()=>matchPreviews?.(displayed,article?extracted?.records.flatMap(record=>record.rows):undefined)??[],[matchPreviews,displayed,article,extracted])
  const [documentOrder,setDocumentOrder]=useState(false)
  // While an Extraction reads, records follow reading order (nearest startPage first); once settled — and on saved
  // cuts — they follow document order, matching one by one, independent of whether any priority values remain.
  const [readingOrder,setReadingOrder]=useState(false)
  const wantReading=livePage&&(Boolean(state&&ACTIVE.has(state.status))||(readingOrder&&Boolean(review)&&!focus))
  if(readingOrder!==wantReading)setReadingOrder(wantReading)
  // The open value's review lives in one element, placed in whichever row shows it. That row changes section when the
  // order is switched or a later snapshot changes why it is checked first; mounted in the row itself, the review would
  // be built again there and lose an unsaved edit, a reading being chosen and the answer to a save in flight.
  const [reviewHost]=useState(()=>Object.assign(window.document.createElement('div'),{className:'contents'}))
  const queue=useMemo(()=>model?oneByOneQueue(model,!documentOrder,learning.sampled):[],[model,documentOrder,learning.sampled])
  const stillToCheck=(item:QueueItem)=>item.row.kind==='to-check'&&!confirmed.has(item.ownerKey)
  const first=queue.filter(item=>checkFirst(item.row)),firstLeft=first.filter(stillToCheck).length
  const order=(documentOrder||hasPriority(queue))?{priority:!documentOrder,onToggle:()=>setDocumentOrder(previous=>!previous),left:firstLeft,done:first.length-firstLeft}:undefined
  // The open composite value's parts as shown, an edited one's linked only where unchanged (`valueParts`). The chosen
  // part (its mark key) is what the value shows on the source: its link (none when it has none), else the whole value's
  // (`valueEvidenceLink`: its first link, or an edit's own Evidence only).
  const linksForTarget=(value:Value,chosen:ValuePart|undefined):readonly ReviewEvidenceLink[]=>{
    if(chosen){
      if(chosen.edited||!chosen.link)return []
      const pathJson=JSON.stringify(chosen.path)
      const matched=value.links.filter(link=>JSON.stringify(link.resultPath)===pathJson)
      return matched.length?matched:[chosen.link]
    }
    if(value.correction?.decision?.action==='EDITED'){
      return (value.correction.decision.evidence??[]).map((ev:{anchorId:string;occurrenceIds:string[]})=>correctionEvidenceLink(value,ev))
    }
    const primary=valueEvidenceLink(value)
    if(!primary)return []
    const pathJson=JSON.stringify(primary.resultPath)
    const matched=value.links.filter(link=>JSON.stringify(link.resultPath)===pathJson)
    return matched.length?matched:[primary]
  }
  const reviewParts=useMemo(()=>review?valueParts(review.value):[],[review])
  const [{ part, occurrenceIndex }, setSelectionTarget] = useState<{ part: string | null; occurrenceIndex: number }>({ part: null, occurrenceIndex: 0 })
  const pendingOccurrence=useRef<{key:string;occurrenceId?:string;anchorId?:string;textSpans?:string}|null>(null)
  // The one place a part is chosen: what was typed for the cell left, in the review still open, is dropped for another cell.
  // Unpicking a cell, choosing a whole value, or anything chosen while other results than the review's are shown
  // (History) drops nothing.
  const choosePart=useCallback((key:string|null,nextOccurrence?:number)=>{
    if(part&&key&&part!==key&&review&&!review.foreign&&id)drafts.drop(draftScope(id,review.version),part)
    setSelectionTarget(previous=>({
      part:key,
      occurrenceIndex:nextOccurrence!==undefined?nextOccurrence:(key!==previous.part?0:previous.occurrenceIndex),
    }))
  },[part,review,id,drafts])
  const [listAnchor,setListAnchor]=useState<string|null>(null)
  const chosenPart=part?reviewParts.find(each=>each.key===part):undefined
  const activeQueueKey=chosenPart?.key??review?.value.id??null
  const activeLink=chosenPart?chosenPart.link:review?valueEvidenceLink(review.value):null
  const activeTargetLinks=useMemo(()=>review?linksForTarget(review.value,chosenPart):[],[review,chosenPart])
  const activeOccurrences=useMemo(()=>valueOccurrences(document,activeTargetLinks),[document,activeTargetLinks])
  const clampedOccurrenceIndex=activeOccurrences.length?Math.min(occurrenceIndex,activeOccurrences.length-1):0
  const showEvidence=useCallback((link:ReviewEvidenceLink)=> {
    if(link.occurrenceIds&&boxAnchorPage(link.evidenceAnchorId)===null)onEvidence(link.evidenceAnchorId,link.occurrenceIds)
    else if(link.occurrenceIds)onEvidence(link.evidenceAnchorId,link.occurrenceIds,link)
    else onEvidence(link.evidenceAnchorId,undefined,link)
  },[onEvidence])
  const stepOccurrence=(delta:-1|1)=>{
    if(activeOccurrences.length<2)return
    const next=(clampedOccurrenceIndex+delta+activeOccurrences.length)%activeOccurrences.length
    setSelectionTarget(previous=>({...previous,occurrenceIndex:next}))
    const occ=activeOccurrences[next]
    if(occ)onEvidence(occ.anchorId,occ.occurrenceId?[occ.occurrenceId]:undefined,occ.link)
  }
  const occurrenceControl:OccurrenceControl|undefined=activeOccurrences.length>=2
    ?{current:clampedOccurrenceIndex+1,total:activeOccurrences.length,onPrevious:()=>stepOccurrence(-1),onNext:()=>stepOccurrence(1)}
    :undefined
  // What one-by-one follows on the source for a value: its link, once the source is there and the rail is open.
  const followKeyFor=useCallback((value:Value,version:number,link:ReviewEvidenceLink|null)=>railOpen&&focus&&document
    ? JSON.stringify([sourceRevisionId,document.preprocessing.preprocess_id,version,value.id,
      link?.resultPath,link?.evidenceAnchorId,link?.precision,link?.occurrenceIds]) : null,
  [railOpen,focus,document,sourceRevisionId])
  // Collapsed, one-by-one follows nothing; expanding follows its value again.
  const followKey=review?followKeyFor(review.value,review.version,activeLink):null
  // A request pending this commit may select another value: the follow waits for it rather than scroll back to this one.
  const requestTaken=Boolean(request&&request.extractionId===id&&page&&railOpen)
  const followRef=useRef({showEvidence,onEvidence,requestTaken,activeLink,
    firstOccurrence:activeOccurrences.length>=2?activeOccurrences[0]:undefined,
    reviewId:review?.value.id})
  useEffect(()=>{followRef.current={showEvidence,onEvidence,requestTaken,activeLink,
    firstOccurrence:activeOccurrences.length>=2?activeOccurrences[0]:undefined,
    reviewId:review?.value.id}})
  // A chosen value shows in its record, whichever way the researcher last toggled it.
  const reveal=(record:string)=>setToggledRecords(previous=>{if(previous.get(record)!==false)return previous;const next=new Map(previous);next.delete(record);return next})
  const selectValue=useCallback((key:string,fromMark=false,occurrenceTarget?:{occurrenceId?:string;anchorId?:string;textSpans?:string})=> {
    // Wait for our saved revision before opening another machine for this value; one the page does not hold is read.
    const valueId=markValueId(key)
    if(blocked.has(valueId))return
    // R36-2: A manual selection in Results supersedes any still-pending deferred channel selection
    // for this extraction so a late snapshot refresh never replaces the researcher's active editor or draft.
    const pendingRequest=selection.snapshot().request
    if(pendingRequest&&pendingRequest.extractionId===id)selection.consume(pendingRequest.seq)
    selectionFromMark.current=fromMark&&focus?valueId:null
    const partKey=key===valueId||key.endsWith('#correction')?null:key
    setListAnchor(key)
    const generation=++selectedGeneration.current
    const value=page?.values.find(each=>each.id===valueId)
    if(value)reveal(value.recordId)
    if(value&&page){
      let nextOccurrence=0
      if(fromMark&&occurrenceTarget){
        const chosen=partKey?valueParts(value).find(each=>each.key===partKey):undefined
        const occs=valueOccurrences(document,linksForTarget(value,chosen))
        nextOccurrence=matchValueOccurrence(occs,occurrenceTarget)
      }
      pendingOccurrence.current=null
      choosePart(partKey,nextOccurrence)
      dispatch({type:'review-opened',value,version:page.snapshotVersion,feedbackVersion:page.feedbackVersion})
    }else if(page&&id){
      pendingOccurrence.current=fromMark&&occurrenceTarget?{key,...occurrenceTarget}:null
      choosePart(partKey,0)
      void api.readValue(id,valueId,{snapshotVersion:page.snapshotVersion,feedbackVersion:page.feedbackVersion,...(page.assessmentVersion===undefined?{}:{assessmentVersion:page.assessmentVersion})}).then(result=> {
        if(generation!==selectedGeneration.current)return
        const [savedValue]=result.values
        if(savedValue){
          reveal(savedValue.recordId)
          if(pendingOccurrence.current?.key===key){
            const chosen=partKey?valueParts(savedValue).find(each=>each.key===partKey):undefined
            const occs=valueOccurrences(document,linksForTarget(savedValue,chosen))
            const matched=matchValueOccurrence(occs,pendingOccurrence.current)
            setSelectionTarget(previous=>({...previous,occurrenceIndex:matched}))
            pendingOccurrence.current=null
          }
          dispatch({type:'review-opened',value:savedValue,version:result.snapshotVersion,feedbackVersion:result.feedbackVersion})
        }else setError('That value is not saved in this snapshot.')
      }).catch(error=>{if(generation===selectedGeneration.current)setError(error.message)})
    }else{
      pendingOccurrence.current=null
      choosePart(partKey,0)
    }
  },[page,id,focus,blocked,choosePart,document,api,selection])
  // Choosing a value in the list, or opening a link to it, shows its Evidence on the source once: in one-by-one the
  // follow does when the value changes what it follows (also once a pending source arrives), else choose does. A
  // mark leaves the source's scroll position alone.
  const choose=useCallback((key:string)=> {
    const valueId=markValueId(key)
    setPassageKeys(previous=>previous.includes(key)||previous.includes(valueId)?previous:[])
    selectValue(key)
    // Match a chosen scalar to its own Evidence. Unlinked parts may not borrow another part's passage.
    const value=page?.values.find(each=>each.id===valueId)??(review?.value.id===valueId&&review.version===page?.snapshotVersion?review.value:undefined)
    const chosen=value&&key!==valueId?valueParts(value).find(part=>part.key===key):undefined
    const link=value&&(key===valueId?valueEvidenceLink(value):chosen?.link)
    if(focus&&value&&link&&(!document||followKeyFor(value,page!.snapshotVersion,link)!==followKey))return
    const occs=value&&link?valueOccurrences(document,linksForTarget(value,chosen)):[]
    if(occs.length>=2){const occ=occs[0]!;onEvidence(occ.anchorId,occ.occurrenceId?[occ.occurrenceId]:undefined,occ.link);return}
    const target=link??(article?previews.find(preview=>preview.key===key)?.link:null)
    if(target)followRef.current.showEvidence(target)
  },[page,selectValue,focus,document,followKeyFor,followKey,review,article,previews,onEvidence])
  // A value link's or a mark's request is taken once: for this Extraction, once its values are read and the rail is
  // open, so a link that arrives while collapsed waits. The live snapshot says whether it is still pending.
  const refreshedSelectionSeq=useRef<number|null>(null)
  useEffect(()=> {
    if(!request||request.extractionId!==id||!page||!railOpen||selection.snapshot().request?.seq!==request.seq)return
    // R32-4 + R33-4: When a selection targets a specific pinned cut (or explicitly the live
    // unpinned run), wait until Results is displaying that exact cut and is caught up to the
    // reader's head (and any compared minimum snapshot/feedback floor) before consuming it.
    if(request.cut!==undefined){
      if(request.cut===null){
        const behindMinCut=Boolean(request.minCut&&(
          page.snapshotVersion<request.minCut.snapshotVersion
          ||(page.snapshotVersion===request.minCut.snapshotVersion&&page.feedbackVersion<request.minCut.feedbackVersion)
        ))
        if(pinned||pageBehindState||behindMinCut){
          if(!pinned&&behindMinCut&&refreshedSelectionSeq.current!==request.seq){
            refreshedSelectionSeq.current=request.seq
            void reader?.refresh({forcePage:true})
          }
          return
        }
      }else if(!historical||page.snapshotVersion!==request.cut.snapshotVersion||page.feedbackVersion!==request.cut.feedbackVersion){
        return
      }
    }
    selection.consume(request.seq)
    // Streamed rows have no saved value to open, even if a click arrives after the preview has disappeared.
    if(request.key.startsWith('reading:'))return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the channel's request, taken once as it arrives
    if(request.navigate)choose(request.key)
    else {
      // A part's mark selects its value and that part.
      const valueId=markValueId(request.key)
      pendingReveal.current=request.key
      const linkedKeys=request.linkedKeys??[request.key]
      setPassageKeys(linkedKeys)
      const owners=new Set(linkedKeys.map(markValueId))
      owners.add(valueId)
      const records=new Set(page.values.filter(value=>owners.has(value.id)).map(value=>value.recordId))
      setToggledRecords(previous=>{const next=new Map(previous);records.forEach(record=>next.set(record,true));return next})
      setFocus(false)
      selectValue(request.key,true,request)
    }
  },[request,id,page,railOpen,pinned,historical,pageBehindState,reader,selection,choose,selectValue])
  // Once the record and review are open, reveal the linked part or value in Results.
  // An explicit Evidence click moves the pane once.
  useEffect(()=>{
    const container=resultsContainer.current,key=pendingReveal.current
    if(!container||!key||review?.value.id!==markValueId(key)||focus||!railOpen)return
    const rows=[...container.querySelectorAll<HTMLElement>('[data-result-key]')]
    const row=rows.find(element=>element.dataset.resultKey===key)??rows.find(element=>element.dataset.resultKey===markValueId(key))
    if(!row)return
    pendingReveal.current=null
    const part=[...row.querySelectorAll<HTMLButtonElement>('[data-result-part-key]')]
      .find(button=>button.dataset.resultPartKey===key)
    scrollWithinPane(container,part??row)
    const button=part??row.querySelector<HTMLButtonElement>('button')
    button?.focus({preventScroll:true})
  },[review,focus,railOpen,passageKeys])
  useEffect(()=> {
    if(!model||!page||!id)return
    const rows=[...model.document,...model.records.flatMap(record=>record.rows)]
    if(review){const row=durableRailRow(review.value,document),index=rows.findIndex(each=>each.key===row.key);if(index<0)rows.push(row);else rows[index]=row}
    const describe=new Map<string,MarkInfo>(rows.map(row=>[row.key,{name:row.name,value:shownValue(row.value),word:row.kind==='to-check'?null:stateLabel(row),style:row.chip?.style??'neutral',color:fieldColor(fieldOrder,row.name)}]))
    const anchors=new Set(document?.evidence_index.anchors.map(anchor=>anchor.anchor_id)??[])
    const linksByKey=new Map<string,(EvidenceLink&{occurrenceIds?:readonly string[]})[]>()
    const savedLinks=[...displayed.flatMap(value=> {
      // A composite value's link to one of its parts is that part's mark, named by it; a link no part names, or one to a
      // part an edit changed (so it has no link), stays the value's.
      const all=valueParts(value)
      const parts=new Map(all.filter(part=>part.link).map(part=>[JSON.stringify(part.path),part]))
      // A cell the researcher edited keeps the passage that printed what was extracted there, named as that: it is
      // never Evidence for the edited value, nor a mark of the reviewed table.
      const editedParts=new Map(all.filter(part=>part.edited).map(part=>[JSON.stringify(part.path),part]))
      // The correction's Evidence is its own mark, named as its value: it lights with any part chosen (`ownsMark`).
      const parent=describe.get(value.id),own=value.correction?.decision.evidence??[]
      if(parent&&own.length)describe.set(`${value.id}#correction`,parent)
      if(parent&&value.correction?.decision.action==='EDITED') {
        const original=durableRailRow({...value,correction:null},document)
        describe.set(value.id,{...parent,name:`${value.node.name} (extracted)`,
          value:shownValue(value.modelValue),
          word:null,style:original.chip?.style??'neutral'})
      }
      const addRaw=(key:string,raw:EvidenceLink&{occurrenceIds?:readonly string[]})=>{
        const group=linksByKey.get(key)??[]
        group.push(raw)
        linksByKey.set(key,group)
      }
      return [...value.links.flatMap(link=> {
        const part=parts.get(JSON.stringify(link.resultPath))
        if(part&&parent)describe.set(part.key,{...parent,name:part.name,value:shownValue(part.value),
          word:part.edited?'Edited':part.approved?'Approved':null,style:durableRailRow(value,document,part).chip?.style??'neutral'})
        const edited=part?undefined:editedParts.get(JSON.stringify(link.resultPath))
        if(edited&&parent)describe.set(edited.key,{...parent,name:`${edited.name} (extracted)`,value:shownValue(edited.extracted),word:null,
          style:durableRailRow(value,document,{...edited,value:edited.extracted,link:edited.readLink??null,edited:false}).chip?.style??'neutral'})
        const key=(part??edited)?.key??value.id
        addRaw(key,link)
        return sourceEvidenceLinks(link,anchors).map(each=>({key,link:each}))
      }),
      ...own.map((evidence:{anchorId:string;occurrenceIds:string[]})=>{
        const correctionLink=correctionEvidenceLink(value,evidence)
        const key=`${value.id}#correction`
        addRaw(key,correctionLink)
        return {key,link:correctionLink,occurrenceIds:evidence.occurrenceIds}
      }),
    ]})]
    const occurrences:MarkOccurrence[]=[]
    for(const [key,rawLinks] of linksByKey) {
      for(const occ of valueOccurrences(document,rawLinks)) {
        occurrences.push({key,index:occ.index,total:occ.total,anchorId:occ.anchorId,
          ...(occ.occurrenceId!==undefined?{occurrenceId:occ.occurrenceId}:{}),
          ...(occ.spans!==undefined?{spans:occ.spans}:{})})
      }
    }
    const savedKeys=new Set(savedLinks.map(saved=>saved.key))
    for(const preview of previews) {
      // Drawing hints only: never fed to review, export or the saved value's Evidence.
      if(savedKeys.has(preview.key))continue
      describe.set(preview.key,{name:`${preview.name} (preview, not verified)`,value:preview.value,word:null,
        style:'preview',color:fieldColor(fieldOrder,preview.field)})
      savedLinks.push({key:preview.key,link:preview.link})
    }
    // Every value's marks are published with the chosen one; the workspace's "Highlight everything" decides which show.
    // Record blocks go beside the links, never among them: they are no Evidence, and nothing selects them.
    selection.publish({marks:{describe,selected:activeQueueKey,savedLinks,extractionId:id,records:blocks,occurrences,currentOccurrence:clampedOccurrenceIndex}})
  },[model,page,selection,review,document,blocks,id,activeQueueKey,fieldOrder,previews,displayed,clampedOccurrenceIndex])
  useEffect(()=>()=>{selection.publish({marks:null,dim:null});selection.hover(null)},[selection])
  useEffect(()=>{
    const {showEvidence,onEvidence:notifyEvidence,reviewId,requestTaken,activeLink:link,firstOccurrence}=followRef.current
    selection.publish({dim:followKey?link:null})
    const fromMark=selectionFromMark.current===reviewId
    selectionFromMark.current=null
    if(followKey&&link&&!fromMark&&!requestTaken){
      if(firstOccurrence)notifyEvidence(firstOccurrence.anchorId,firstOccurrence.occurrenceId?[firstOccurrence.occurrenceId]:undefined,firstOccurrence.link)
      else showEvidence(link)
    }
  },[followKey,selection])
  useEffect(()=> {
    if(id&&page)onReviewProgress?.({extractionId:id,snapshotVersion:page.snapshotVersion,feedbackVersion:page.feedbackVersion,
      required:page.reviewCounts.required,toCheck:page.reviewCounts.toCheck,finalized:reviewState(page)==='reviewed'})
  },[id,page,onReviewProgress])
  useEffect(()=>()=>onReviewProgress?.(null),[onReviewProgress])
  useEffect(()=> {
    const generations=readGenerations.current
    return()=>{++generations.snapshot}
  },[])
  // An explicitly opened cut is read here, again after a failure that may pass; the latest results are the reader's.
  useEffect(()=> {
    const cut=linkedCut.current
    if(!id||!cut)return
    const controller=new AbortController(),generation=readGenerations.current.snapshot
    let retry:ReturnType<typeof setTimeout>|undefined
    const read=()=>void api.readValues(id,{snapshotVersion:cut.snapshotVersion,feedbackVersion:cut.feedbackVersion},controller.signal).then(next=> {
      if(generation===readGenerations.current.snapshot){dispatch({type:'cut-opened',cut,page:next});setError(null)}
    },error=> {
      if(controller.signal.aborted)return
      setError(error instanceof Error?error.message:'Unable to load the saved snapshot.')
      if(isTransientReadError(error))retry=setTimeout(read,1500)
    })
    read()
    return()=>{controller.abort();clearTimeout(retry)}
  },[id,api,isTransientReadError])
  // A pinned live snapshot follows remote decisions and recovers a missing local delta at its own snapshot.
  const liveCut=results.cut&&results.cut.feedbackVersion===undefined?results.cut.snapshotVersion:null
  const observedHead=Math.max(state?.feedbackVersion??0,reading?.cellFeedbackFloor??0)
  const awaited=pending.length?Math.max(...pending.map(receipt=>receipt.feedbackVersion)):
    liveCut!==null&&page&&page.feedbackVersion<observedHead?observedHead:null
  useEffect(()=> {
    if(!id||liveCut===null||awaited===null)return
    const controller=new AbortController()
    let retry:ReturnType<typeof setTimeout>|undefined
    const read=()=>void api.readValues(id,{snapshotVersion:liveCut},controller.signal).then(next=>{if(!controller.signal.aborted)dispatch({type:'cut-read',page:next})},error=> {
      if(controller.signal.aborted)return
      if(isTransientReadError(error))retry=setTimeout(read,1500)
      else setError(error instanceof Error?error.message:'Unable to load the saved snapshot.')
    })
    read()
    return()=>{controller.abort();clearTimeout(retry)}
  },[id,liveCut,awaited,api,isTransientReadError])
  // The chat's proposed changes to these values (ADR 0035) show on their rows until saved or discarded. Once per
  // proposal the list shows every value, with each changed value's record open, and the first change is brought into view.
  const proposedChanges=proposed&&!readOnly&&!historical&&proposed.extractionId===id&&(proposed.snapshotVersion===undefined||!page||proposed.snapshotVersion===page.snapshotVersion)?proposed.changes:null
  const proposalKey=proposedChanges?proposed!.key:null
  const [revealedProposal,setRevealedProposal]=useState<number|null>(null)
  if(proposalKey!==null&&revealedProposal!==proposalKey&&model) {
    setRevealedProposal(proposalKey)
    setFocus(false);setFilter('all')
    const owners=model.records.filter(record=>record.key&&record.rows.some(row=>proposedChanges!.has(row.key)))
    if(owners.length)setToggledRecords(previous=>new Map([...previous,...owners.map(record=>[record.key!,true] as const)]))
  }
  useEffect(()=> {
    const container=resultsContainer.current
    if(revealedProposal===null||!container||!proposedChanges)return
    const first=[...container.querySelectorAll<HTMLElement>('[data-result-key]')].find(row=>proposedChanges.has(row.dataset.resultKey!))
    if(first)scrollWithinPane(container,first)
  // Once per proposal: a later read of the values leaves the scroll where the researcher put it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[revealedProposal])
  if(!state||!latestPage||!page||!attempt||!id||!model||!reader) return <><p role={shownError?'alert':'status'} className="p-3 text-secondary [overflow-wrap:anywhere]">{shownError??'Loading saved extraction results…'}</p>
    {reconnect&&<div className="px-3 pb-3">{reconnect}</div>}
    {historySlot&&createPortal(<p className="p-3 text-secondary [overflow-wrap:anywhere]">{shownError??'Loading…'}</p>,historySlot)}</>
  const terminal=state.status==='STOPPED'||state.status==='STOPPING'
  const active=ACTIVE.has(state.status)
  const idle=['PAUSED','FAILED','COMPLETED'].includes(state.status)
  const command=async(action:string)=> {
    if(displayedReadOnly||isLockedNow())return null
    setBusy(true);setError(null)
    try {const receipt=await api.control(id,{id:crypto.randomUUID(),expectedVersion:state.controlVersion,action});await reader.refresh();return receipt}
    catch(e){setError(e instanceof Error?e.message:'Unable to save control.');return null}
    finally{setBusy(false)}
  }
  // What is shown stays as it is while the destination loads, and if that read fails: the cut opens once it is read.
  const selectPage=async(query:Cut)=> {
    ++selectedGeneration.current
    const generation=++readGenerations.current.snapshot
    try {
      const next=await api.readValues(id,{snapshotVersion:query.snapshotVersion,...(query.feedbackVersion===undefined?{}:{feedbackVersion:query.feedbackVersion})})
      if(generation!==readGenerations.current.snapshot)return null
      // Another cut than the one shown: what was chosen or is being saved on that one does not follow it here.
      if(query.feedbackVersion!==undefined||next.snapshotVersion!==page.snapshotVersion){
        ++selectedGeneration.current
        if(part||reviewParts.some(item=>item.reviewable)){dispatch({type:'review-closed'});setFocus(false);setSelectionTarget({part:null,occurrenceIndex:0})}
      }
      dispatch({type:'cut-opened',cut:query,page:next})
      return next
    }
    catch(error){if(generation===readGenerations.current.snapshot)setError(error instanceof Error?error.message:'Unable to load the saved snapshot.');return null}
  }
  // A saved decision moves one-by-one to the next value at once; the saved results and counts follow.
  const saved=(acknowledgement?:ReviewAcknowledgement)=> {
    const beforeSettled=savingReview?.key===reviewKey?savingReview.settled:undefined
    setSavingReview(null)
    const decisions=new Map(confirmed)
    if(acknowledgement&&review){
      const kind=({APPROVED:'approved',EDITED:'edited',REJECTED:'rejected',PENDING:'to-check'} as const)[acknowledgement.action]
      const {valueId,revision,feedbackVersion}=acknowledgement
      dispatch({type:'saved',receipt:{valueId,version:review.version,revision,feedbackVersion,kind}})
      if(review.version===page.snapshotVersion&&!page.values.some(value=>value.id===valueId&&reviewRevision(value)>=revision))decisions.set(valueId,kind)
    }
    const awaiting=new Set([...blocked,...(acknowledgement?[acknowledgement.valueId]:[])])
    // A save that answers after History changed the results shown: one by one does not go on from it here.
    const sameCut=!review?.foreign
    // The next value is the saved decision's own sequence's: what the review learns from it, before its read arrives.
    const next=focus&&sameCut?(acknowledgement&&extracted
      ? learning.nextAfter(extracted,!documentOrder,activeQueueKey,awaiting,undefined,beforeSettled,decisions)
      : nextToCheck(queue,activeQueueKey,awaiting)):null
    dispatch({type:'review-closed'});setEditing(null)
    if(!sameCut)setFocus(false)
    void reader.refresh()
    if(next)selectValue(next)
  }
  const closeReview=()=>{clearFlushError();++selectedGeneration.current;pendingReveal.current=null;pendingOccurrence.current=null;setSelectionTarget(previous=>({...previous,occurrenceIndex:0}));setPassageKeys([]);setSavingReview(null);dispatch({type:'review-closed'});setFocus(false)}
  const showLatest=()=>{
    linkedCut.current=null
    ++readGenerations.current.snapshot
    // A review opened on a decision cut goes with it (the reducer drops it).
    if(results.review?.opened==='decision'||part&&pinned){
      closeReview()
      menuButton.current?.focus({preventScroll:true})
    }else ++selectedGeneration.current
    dispatch({type:'latest-shown'})
  }
  const openNext=()=> {const next=nextToCheck(queue,activeQueueKey,blocked);if(next)selectValue(next);else dispatch({type:'review-closed'})}
  // A named pair locks the values, but the researcher may still finalize that exact pair once. An
  // existing Finalized Review stays immutable. No action here implicitly approves newer decisions.
  const reviewed=reviewState(page)
  const canSave=!readOnly&&!effectiveLocked&&!active&&settled&&reviewed!=='reviewed'&&page.total>0&&page.reviewCounts.toCheck===0
  const readOnlyNote=!displayedReadOnly?undefined:historical&&reviewed!=='reviewed'
    ?`Results ${page.snapshotVersion} · decisions ${page.feedbackVersion} · values locked.`:'Saved review, view only.'
  const finalize=(then?:()=>void)=> {
    if(!canSave||isLockedNow())return
    setAskSave(false)
    // A cut opened while it is being marked (History's Open, Show the latest results) stays shown.
    const generation=readGenerations.current.snapshot
    const cut={snapshotVersion:page.snapshotVersion,feedbackVersion:page.feedbackVersion}
    void trackSave(async()=>{
      try {
        await api.finalize(id,cut)
        if(pinned&&generation===readGenerations.current.snapshot)await selectPage(historical?cut:{snapshotVersion:cut.snapshotVersion})
        else await reader.refresh({forcePage:true})
        clearFlushError()
        setError(null);setNotice('Marked as reviewed.')
        onReviewFinalized?.()
        then?.()
      } catch(error) {
        const message=error instanceof Error?error.message:'Unable to mark as reviewed.'
        setError(message)
        setFlushError(message)
      }
    })
  }
  // The ordinary research table of the cut shown: built from the values already read, so a long run's saved history
  // is never downloaded for it (History stays one tab away for audit).
  const exportSaved=async(format:ExportFormat,choices:ExportChoices)=> {
    if(exportRequest.current)return
    // The dialog was open when a save answered: say why nothing is downloaded.
    if(!settled){setExportState({status:'failed',message:'Your last decision is still being saved. Export again in a moment.'});return}
    const controller=new AbortController()
    exportRequest.current=controller
    setExportState({status:'pending',format})
    try {
      const sourceName=sourceDocumentName??document?.document.source.original_filename??`extraction-${id}`
      const savedExport=await api.exportResult({state,page},format,choices,sourceName,controller.signal)
      if(!controller.signal.aborted)setExportState(savedExport===false?null:{status:'started'})
    } catch(error) {
      if(!controller.signal.aborted)setExportState({status:'failed',message:error instanceof TypeError
        ? 'Could not export: the connection was interrupted. Check your connection and try again.'
        : `Could not export: ${error instanceof Error?error.message:'Unable to prepare the saved values.'} Try again.`})
    } finally {exportRequest.current=null}
  }
  const counts={...model.counts,...page.reviewCounts}
  const quiet=quietRevision({page,state,current:currentSchema,controlled,readOnly:displayedReadOnly})
  // While History is open only the live head is polled; its cached page can predate that head.
  const headSnapshot=pinned?Math.max(latestPage.snapshotVersion,state.snapshotVersion):latestPage.snapshotVersion
  const headFeedback=pinned?Math.max(latestPage.feedbackVersion,observedHead):latestPage.feedbackVersion
  const headAssessment=pinned&&state.snapshotVersion===page.snapshotVersion?state.assessmentVersion??latestPage.assessmentVersion:latestPage.assessmentVersion
  // A named decision cut stays read-only even when its versions coincide with the live head.
  const latest=!historical&&headSnapshot===page.snapshotVersion&&headFeedback===page.feedbackVersion
    &&(headAssessment??0)===(page.assessmentVersion??0)
  // An earlier cut names itself in the status line: the run's word and details stay the latest state's.
  const status=statusLine(state,model,article,reviewed==='reviewed')
  const help=state.status==='FAILED'&&failureHelp?.code===state.failure?.code?failureHelp:undefined
  if(help)status.failure=help.summary
  // The header says only that a completed run is completed: its list shows the records. The chat keeps the whole line.
  if(status.mark==='completed'&&(article||model.records.some(record=>record.state==='finished')))status.rest=''
  if(page.snapshotVersion<headSnapshot)status.rest=[status.rest,`· Results ${page.snapshotVersion} of ${headSnapshot}`].filter(Boolean).join(' ')
  if(onOpenLatest) {
    const started=attempt?.createdAt?new Date(attempt.createdAt).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):null
    status.rest=[status.rest,`·${started?` Extraction ${started} ·`:''} not the latest`].filter(Boolean).join(' ')
    status.onLatest=onOpenLatest
  }
  const recordOf=(key:string)=>model.records.find(record=>record.rows.some(row=>row.key===key))?.label??'Document'
  // The open review stays in its row while newer results arrive (moving it would lose an open edit); only a value the
  // results shown do not hold opens above the list.
  const shownVersion=review?page.values.find(value=>value.id===review.value.id):undefined
  const openFirstSource=review&&shownVersion&&livePage&&review.opened==='latest'&&page.snapshotVersion>review.version
    &&!blocked.has(review.value.id)
    &&review.value.node.type!=='object'&&review.value.node.type!=='array'&&!review.value.disagreement?.length
    &&reviewRevision(review.value)===reviewRevision(shownVersion)&&sameValue(review.value,shownVersion)
    &&!valueEvidenceLink(review.value)&&valueEvidenceLink(shownVersion)
    ? ()=>dispatch({type:'review-opened',value:shownVersion,version:page.snapshotVersion,feedbackVersion:page.feedbackVersion}) : undefined
  const inline=Boolean(shownVersion)
  // Picking a part of the open value shows its Evidence once, as choose does a value's; one by one, the follow does.
  const pick:PartPick|undefined=review&&reviewParts.length?{valueId:review.value.id,selected:chosenPart?.key??null,
    parts:new Map(reviewParts.map(each=>[each.key,each])),onPick:key=> {
      choosePart(key)
      const chosen=key===null?undefined:reviewParts.find(each=>each.key===key)
      const link=key===null?valueEvidenceLink(review.value):chosen?.link
      if(!focus&&link){
        const occs=valueOccurrences(document,linksForTarget(review.value,chosen))
        if(occs.length>=2){const occ=occs[0]!;onEvidence(occ.anchorId,occ.occurrenceId?[occ.occurrenceId]:undefined,occ.link)}
        else showEvidence(link)
      }
    }}:undefined
  const cellReviewGeneration=selectedGeneration.current
  // A cell save answers after the view may have moved on: this is the handler of the render it was started from.
  const onCellSaved=(receipt:DurableCellReceipt,approvedKey?:string,changedKey?:string)=> {
    const beforeSettled=savingReview?.key===reviewKey?savingReview.settled:undefined
    const version=review!.version,valueId=review!.value.id
    setSavingReview(previous=>previous?.key===reviewKey?null:previous)
    // A legacy receipt still confirms the write, but only a full read can establish its result.
    const delta=receipt.extractionId===id&&receipt.snapshotVersion===version&&receipt.valueId===valueId?receipt:undefined
    const patched=delta&&reader.acceptCell(delta)
    dispatch({type:'saved',receipt:{valueId,version,revision:receipt.revision,feedbackVersion:receipt.feedbackVersion},cell:delta})
    const current=reader.snapshot().latestPage
    if(!patched&&!pinned&&current&&current.feedbackVersion<receipt.feedbackVersion)void reader.refresh()
    const base=pinned?page:current
    const observedValue=base?.snapshotVersion===version&&base.feedbackVersion>=receipt.feedbackVersion
      &&base.values.some(item=>item.id===valueId&&reviewRevision(item)===receipt.revision)
    const applied=observedValue?base:pinned&&delta?applyCellReceipt(page,delta):patched
    const value=applied?.values.find(item=>item.id===valueId)
    if(!value||selectedGeneration.current!==cellReviewGeneration)return
    // A save made from the list removes what held the keyboard focus (the cell's editor, its Approve or Undo): the
    // changed cell takes it, as a cancelled edit gives it back.
    if(!focus&&changedKey&&window.document.activeElement===window.document.body)pendingReveal.current=changedKey
    if(!focus||!approvedKey)return
    const approved=decidedCells(value)
    // As a saved decision does: the sequence this approval makes, by what the review learns from it.
    const next=learning.nextAfter(
      durableRailModel(applied!,document,pinned?null:progress,fieldOrder),
      !documentOrder,approvedKey,blocked,item=>approved.has(item.key),beforeSettled)
    if(!next)dispatch({type:'review-closed'})
    else if(markValueId(next)!==value.id)selectValue(next)
    else choosePart(next)
  }
  const reloadCells=async(attempt?:UnconfirmedCellChange)=> {
    const version=page.snapshotVersion
    attempt??=reader.snapshot().cellReads?.get(version)?.attempt
    const token=reader.beginCellRead(version,attempt?'Checking the outcome of the cell save…':'Checking saved cells…',attempt)
    try {
      let next:DurablePage|null=null
      if(!pinned){
        await reader.refresh({forcePage:true})
        const refreshed=reader.snapshot()
        if(refreshed.pageError||refreshed.error)throw new Error('Unable to reload saved cells.')
        if(refreshed.latestPage?.snapshotVersion===version)next=refreshed.latestPage
      }
      next??=await api.readValues(id,{snapshotVersion:version})
      if(next.snapshotVersion!==version)throw new Error('The saved result changed while checking the cell.')
      dispatch({type:'cut-read',page:next})
      if(attempt&&selectedGeneration.current===cellReviewGeneration){
        const saved=next.values.find(value=>value.id===attempt.valueId)
        const parts=saved?valueParts(saved):[]
        const matches=saved&&reviewRevision(saved)>attempt.expectedRevision&&attempt.keys.every(key=>{
          const cell=parts.find(part=>part.key===key)
          return cell&&(attempt.value!==undefined?cell.edited&&cell.value===attempt.value:
            attempt.approved?cell.approved&&!cell.edited:!cell.approved&&!cell.edited)
        })
        setNotice(matches?'The saved cells match your change. Your draft is kept.':'The saved cells differ from the attempted change. Your draft is kept.')
      }
      reader.finishCellRead(version,token)
    } catch(error){
      reader.finishCellRead(version,token,'Saved cells could not be synchronized. Reload to check the saved result.')
      throw error
    }
  }
  const sameSnapshot=page.snapshotVersion===review?.version
  // Keep an assessment that arrives after opening the card when the results advance to another snapshot.
  if(review&&sameSnapshot&&shownVersion?.check&&shownVersion.check!==results.review?.value.check)dispatch({type:'review-checked',check:shownVersion.check})
  const hasParts=queue.some(item=>item.key!==item.ownerKey)
  const savingOpenOwners=new Set([...model.document,...model.records.flatMap(record=>record.rows)]
    .filter(row=>row.kind==='to-check'&&(blocked.has(row.key)||confirmed.has(row.key))).map(row=>row.key)).size
  const valuesLeft=Math.max(0,counts.toCheck-savingOpenOwners)
  const valueReview=review&&<ValueReview part={chosenPart} pick={pick} occurrence={occurrenceControl} onCellReload={reloadCells} onCellSaved={onCellSaved} drafts={drafts} onSaveStart={onSaveStart} onSaveEnd={onSaveEnd} onWholeSaveStart={onWholeSaveStart} onWholeSaveEnd={onWholeSaveEnd} onWholeSaveDetach={onWholeSaveDetach} onTrackSave={trackSave} onSaveError={setFlushError} onClearSaveError={clearFlushError} reviewApi={reviewApi} key={reviewKey!} id={id} projectId={state.projectId} sourceDocumentId={attempt.sourceDocumentId} article={article} value={review.value} snapshotVersion={review.version} document={document}
    recordLabel={recordOf(review.value.id)} onFirstSource={openFirstSource} newer={Boolean(shownVersion)&&page.snapshotVersion>=review.version&&!sameValue(review.value,shownVersion!)} foreign={review.foreign} onSaved={saved} onClose={closeReview} focus={focus} onNext={openNext} onPrevious={()=>selectValue(previousInQueue(queue,activeQueueKey??review.value.id))} onGo={selectValue} queue={queue} valuesLeft={valuesLeft} blocked={blocked} keyboardRoot={keyboardRoot} headerSlot={headerSlot}
    sameSnapshot={sameSnapshot} order={order} notice={focus&&sameSnapshot?learning.noticeOn(activeQueueKey):null} onKeep={learning.keep}
    menuOpen={menuOpen} detailsOpen={detailsOpen} exportOpen={exportOpen} onCloseOverlay={overlay=>overlay==='dialog'?setExportOpen(false):overlay==='menu'?setMenuOpen(false):setDetailsOpen(false)} readOnly={readOnly||historical||review.foreign||Boolean(syncMessage)} locked={effectiveLocked} isLockedNow={isLockedNow} onOpenSavedCorrection={onOpenSavedCorrection}/>
  const linkedKeys=new Set(passageKeys.flatMap(key=>[key,markValueId(key)]))
  const anchoredKey=listAnchor&&review?.value.id===markValueId(listAnchor)?listAnchor:null
  // The values that lead the list while one is still to check first: those and the few of the rest that come early
  // among them, as one by one meets them, each while still to check.
  const prioritized=documentOrder?[]:queue.filter(item=>{
    const selected=item.key===anchoredKey
    return (firstLeft>0&&(checkFirst(item.row)||item.early)?stillToCheck(item)||selected:selected&&checkFirst(item.row))&&
      (passesFilter(item.row,filter)||selected||linkedKeys.has(item.key))
  })
  const inlineKey=anchoredKey&&prioritized.some(item=>item.key===anchoredKey)?anchoredKey:review?.value.id??null
  const isOpen=(record:RailRecord)=>toggledRecords.get(record.key!)??(Boolean(opening?.live)||record.key===opening?.first||record.key===reviewedRecord)
  const valuesById=new Map(page.values.map(value=>[value.id,value]))
  // What the open review has focused, read before the commit: taking its row out of the page drops the focus, so the
  // field being typed in is given it back where the review is placed next.
  const typing=reviewHost.contains(window.document.activeElement)?window.document.activeElement as HTMLElement:null
  const renderValue=(row:RailRow,pinnedRow:boolean)=>{
    const owner=valuesById.get(markValueId(row.key))
    const reason=row.parts?.length?null:rowReason(row)
    const change=proposedChanges?.get(row.key)??null
    const preview=row.kind==='reading'?previews.find(each=>each.key===row.key):null
    return <div style={evidenceColorVars(fieldColor(fieldOrder,owner?.node.name??row.name))}>
      {inline&&row.key===inlineKey?<>
        {change&&<div className="px-2 pt-1.5"><ProposedValueChange node={owner?.node??null} change={change}/></div>}
        <div className="contents" ref={slot=>{if(slot&&reviewHost.parentNode!==slot){slot.append(reviewHost);typing?.focus({preventScroll:true})}}}/>
      </>:<ReviewRow row={{...row,reason}} selected={false} pinned={pinnedRow} onSelect={()=>choose(row.key)} onPreview={preview?()=>showEvidence(preview.link):undefined} proposed={change}
        canDecide={false} saved={readOnly} editing={false} node={owner?.node??null} onDecide={()=>{}} onEdit={()=>{}} onCancelEdit={()=>{}} onUndo={()=>{}}/>}
    </div>
  }
  const openOneByOne=()=>{
    setFocus(true)
    const current=queue.find(item=>item.key===activeQueueKey)??queue.find(item=>item.ownerKey===review?.value.id)
    const first=current&&!blocked.has(current.ownerKey)?current.key:nextToCheck(queue,null,blocked)
    if(first&&first!==activeQueueKey)selectValue(first)
  }
  return <div ref={keyboardRoot} className="relative flex h-full min-h-0 flex-col"
    onKeyDown={event=>{if((!focus||readOnly||!review)&&event.key==='Escape'&&menuOpen&&!event.defaultPrevented&&!event.repeat&&!event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.currentTarget.closest('[hidden]')){event.preventDefault();setMenuOpen(false)}}}>
    <ResultsHeader status={status} slot={headerSlot}
      counts={counts} running={active} hasParts={hasParts} reviewSaved={reviewed==='reviewed'} changedAfterReview={reviewed==='changed'} readOnlyNote={readOnlyNote}
      actions={{oneByOne:!displayedReadOnly&&!focus?{disabled:queue.length===0?(active?'Available once a record is read':'Nothing to review here'):nextToCheck(queue,null,blocked)===null?'Nothing left to check here':null}:null,
        saveReview:canSave?'Mark as reviewed':null,list:focus}}
      chips={!focus} filter={filter} onFilter={setFilter} detailsOpen={detailsOpen} menuOpen={menuOpen} menuRef={menuButton}
      onDetails={()=>setDetailsOpen(open=>!open)} onMenu={()=>setMenuOpen(open=>!open)} onShowDetails={()=>setDetailsOpen(true)}
      onOneByOne={openOneByOne} onSaveReview={()=>finalize()} onList={()=>{++selectedGeneration.current;setFocus(false)}}/>
    {(blocks.length>0||previews.length>0)&&<p role="note" className="m-0 shrink-0 border-b border-line px-3 py-1 text-compact text-ink-muted">
      {blocks.length>0&&<span>Light blue, dashed: a record still being found, its limits may change. Light blue, underlined: a record with settled limits. Other highlights are Evidence. </span>}
      {previews.length>0&&<span>Preview highlights show matching text. Citations are still being checked.</span>}</p>}
    {(!observed||syncMessage||awaitingCellRead||pinnedBehindHead||pageBehindState&&shownError)&&<div className="p-3 text-secondary"><p role="status">{syncMessage??'Decision saved. Synchronizing the displayed result…'}</p>
      <Button onClick={()=>void reloadCells().catch(()=>{})}>Reload saved result</Button></div>}
    <PdfReadingWarnings issues={page.coverage?.diagnostics?.issues}/>
    <ResultSchemaNotice page={page} state={state} current={currentSchema} controlled={controlled} readOnly={displayedReadOnly} onSchema={onSchema}
      diffRevisionId={noticeDiffRevId}
      schemaDiff={noticeSchemaDiff}
      sameDefinition={allProducersSameDefinition}
      onCompareTemplate={onCompare?(fromRevisionId,toRevisionId,schemaFamilies)=>{
        const fromSchemaId=schemaFamilies?.fromSchemaId??familyIdForRevision(fromRevisionId)??undefined
        const toSchemaId=schemaFamilies?.toSchemaId??currentSchema?.extractionSchemaId??extractionSchemaId??undefined
        onCompare({mode:'template',fromRevisionId,toRevisionId,...(fromSchemaId?{fromSchemaId}:{}),...(toSchemaId?{toSchemaId}:{})})
      }:undefined}
      onCompareRuns={onCompare&&id?()=>onCompare({mode:'runs',targetExtractionId:id,...(results.cut!==null?{targetCut:{snapshotVersion:page.snapshotVersion,feedbackVersion:page.feedbackVersion}}:{})}):undefined}/>
    {menuOpen&&<ResultsMenu items={[
      {label:'Export…',disabled:exportState?.status==='pending'?'Exporting…':!settled?'Saving your decision…':page.total===0?'Nothing saved to export yet':null,onSelect:()=>{setMenuOpen(false);setExportOpen(true)}},
      ...(onCompare&&id?[{label:'Compare with another run…',onSelect:()=>{setMenuOpen(false);onCompare({mode:'runs',targetExtractionId:id,...(results.cut!==null?{targetCut:{snapshotVersion:page.snapshotVersion,feedbackVersion:page.feedbackVersion}}:{})})}}]:[]),
      // Offered once per edit session: another acknowledgement would move the open draft's fence.
      ...(!displayedReadOnly&&!terminal&&editing===null?[{label:'Change inputs',disabled:busy?'Saving…':effectiveLocked?'Locked…':null,
        onSelect:()=>{if(isLockedNow())return;setMenuOpen(false);void command('editing').then(receipt=>{if(receipt)setEditing(receipt.controlVersion)})}}]:[]),
      // What the header no longer says at rest: the open value's history, the Template revision the results used,
      // and the workspace's own entries.
      ...(review&&onValueHistory?[{label:'History of this value',onSelect:()=>{setMenuOpen(false);onValueHistory(id,review.value.id,review.value.node.name)}}]:[]),
      ...(quiet?[{label:`Template revision ${quiet.revisionNumber}`,onSelect:()=>{setMenuOpen(false);setDetailsOpen(true)}}]:[]),
      ...(menuItems??[]).map(item=>({...item,onSelect:()=>{setMenuOpen(false);item.onSelect()}})),
    ]}/>}
    {askSave&&canSave&&<ModalDialog className="m-auto w-[min(92vw,360px)] rounded-card border border-line bg-surface p-4 text-ink" labelledBy={`${id}-save-review`}
      onDismiss={()=>setAskSave(false)}>
      <h3 id={`${id}-save-review`} className="m-0 text-content font-semibold">All values checked</h3>
      <p className="mt-1 mb-0 text-secondary text-ink-muted">Mark this document as reviewed?</p>
      <div className="mt-4 flex flex-col gap-2">
        {nextReview&&<Button variant="positive" size="md" onClick={()=>finalize(nextReview.open)}>Yes, and open {nextReview.name}</Button>}
        <Button variant={nextReview?'secondary':'positive'} size="md" onClick={()=>finalize()}>{nextReview?'Yes, stay here':'Yes'}</Button>
        <Button variant="ghost" size="md" onClick={()=>setAskSave(false)}>Not yet</Button>
      </div>
    </ModalDialog>}
    <ExtractionResultExportControl open={exportOpen} schemaNodes={exportFields} returnFocusRef={menuButton} onDismiss={()=>setExportOpen(false)}
      onExport={(format,choices)=>{setExportOpen(false);void exportSaved(format,choices)}}/>
    {exportState&&<div className="shrink-0 border-b border-line p-3 text-secondary">
      {exportState.status==='failed'
        ? <p role="alert" className="m-0 text-danger [overflow-wrap:anywhere]">{exportState.message}</p>
        : <p role="status" aria-label="Export progress" className="m-0">
          {exportState.status==='pending'?`Preparing ${({xlsx:'Excel',csv:'CSV',json:'JSON'} as const)[exportState.format]} export of results ${page.snapshotVersion}…`:(api.capabilities?.exportCompleteMessage??'Download started. Check your browser’s downloads.')}
        </p>}
    </div>}
    {(detailsOpen||shownError||notice||state.pendingSelection||editing!==null||!latest||state.sourceRevisionId!==documentRevisionId)&&<div className="max-h-[60%] shrink-0 space-y-2 overflow-y-auto border-b border-line p-3">
      {detailsOpen&&<div className="space-y-1 text-secondary">
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 [&>dd]:m-0 [&>dd]:min-w-0 [&>dd]:[overflow-wrap:anywhere] [&>dt]:text-ink-muted">
          {attempt.createdAt&&<><dt>Started</dt><dd>{savedAt(attempt.createdAt)}</dd></>}
          {quiet&&<><dt>Template</dt><dd>{resultSchemaLabel(quiet)}</dd></>}
          <dt>Inputs</dt><dd>version {state.selection.ordinal}{state.selection.ordinal>1?'; earlier values keep the inputs they were read with':''}</dd>
          {state.failure&&<><dt>Failure</dt><dd>{help&&<p className="m-0">{help.detail}</p>}{state.failure.code}</dd></>}
        </dl>
        {onShowHistory&&<button type="button" className={linkClass} onClick={onShowHistory}>History of this extraction</button>}
      </div>}
      {!displayedReadOnly&&state.pendingSelection&&<div className="space-y-2 text-secondary"><p>Changes pending — apply or discard, then resume.</p><div className="flex gap-2">
        <Button variant="positive" disabled={!idle||busy||effectiveLocked||state.pendingSelection.id===state.selection.id} onClick={()=> {if(isLockedNow())return;setBusy(true);void api.adoptSelection(id,{expectedVersion:state.controlVersion,selectionId:state.pendingSelection.id,reprocessValueIds:requiresCleanRestart?[]:[...reprocess]}).then(()=>{setReprocess(new Set());saved()}).catch(e=>setError(e.message)).finally(()=>setBusy(false))}}>Apply changes</Button>
        <Button disabled={busy||effectiveLocked} onClick={()=>void command('discard').then(receipt=>{if(receipt)setReprocess(new Set())})}>Discard changes</Button>
      </div>{requiresCleanRestart
        ?<p role="note" className="text-compact text-ink-muted">Applying these changes starts fresh on the replacement model; all records will be processed again.</p>
        :<details><summary className="cursor-pointer">Reprocess completed values (optional)</summary><p className="text-compact text-ink-muted">Selected values receive new model versions. Earlier versions and corrections remain saved.</p>
          {page.values.filter(v=>v.processing==='saved').map(v=><label key={v.id} className="flex gap-2"><input type="checkbox" className="shrink-0" checked={reprocess.has(v.id)} onChange={e=>setReprocess(previous=>{const next=new Set(previous);if(e.target.checked)next.add(v.id);else next.delete(v.id);return next})}/><span className="min-w-0 [overflow-wrap:anywhere]">{v.node.name} · {v.recordId.slice(0,8)}</span></label>)}
        </details>}</div>}
      {editing!==null&&<div hidden={displayedReadOnly}><DurableInputs attempt={attempt} state={state} acknowledged={editing}
        currentSchema={currentSchema?.schemaRevisionId??null} locked={displayedReadOnly||effectiveLocked}
        onSaved={saved} onEdited={reader.refresh} onCancel={()=>setEditing(null)}/></div>}
      {shownError&&<p role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{shownError}</p>}
      {reconnect}
      {notice&&<p role="status" className="text-secondary">{notice}</p>}
      {state.sourceRevisionId!==documentRevisionId&&<p className="text-secondary">Review uses the Source Representation saved with this Extraction.</p>}
      {!latest&&<p role="status" className="m-0 text-secondary">Showing saved results {page.snapshotVersion}{reviewed==='reviewed'?' · reviewed':''}.{' '}
        <button type="button" className={linkClass} onClick={showLatest}>Show the latest results</button></p>}
    </div>}
    <div ref={resultsContainer} className="min-h-32 flex-1 space-y-3 overflow-y-auto bg-canvas p-2">
      {historySlot&&createPortal(<div className="space-y-3 p-3">
        <History key={`${id}:${state.snapshotVersion}:${state.selection.id}:${page.finalization?.id??''}`} id={id} projectId={projectContextId??state.projectId??null} shown={historyShown} current={page.snapshotVersion} live={page.feedbackVersion===headFeedback} review={page.finalization?.id??null}
          onCompare={onCompare?(version,feedback)=>onCompare({mode:'runs',baselineExtractionId:id,...(feedback===undefined?{baselineKey:`${id}@s${version}:latest`}:{baselineCut:{snapshotVersion:version,feedbackVersion:feedback}}),targetExtractionId:id,targetCut:{snapshotVersion:page.snapshotVersion,feedbackVersion:page.feedbackVersion}}):undefined}
          onSnapshot={(version,feedback)=>{
            const read=selectPage({snapshotVersion:version,...(feedback===undefined?{}:{feedbackVersion:feedback})})
            onShowResults?.(read)
          }}/>
      </div>,historySlot)}
      {page.coverage?.historicalProposals&&Object.keys(page.coverage.historicalProposals).length>0&&<details className="rounded-md border border-line p-3"><summary className="cursor-pointer text-secondary font-semibold">Remaining-source proposals need review</summary><pre className="whitespace-pre-wrap break-words text-compact">{JSON.stringify(page.coverage.historicalProposals,null,2)}</pre></details>}
      {review&&(focus||!inline)&&<div data-result-key={review.value.id} style={evidenceColorVars(fieldColor(fieldOrder,review.value.node.name))} className="space-y-2 border-b border-line pb-3">{valueReview}</div>}
      {focus&&!review&&<p role="status" className="py-4 text-center text-secondary">All saved values are checked. New ones show up here as they arrive.</p>}
      {!focus&&(article&&page.total===0&&active&&pinned?<p className="m-0 px-1 py-6 text-center text-secondary text-ink-muted">Reading the document…</p>
        :<ReviewList model={model} article={article} hasParts={hasParts} finding={!article&&page.total===0&&active&&!state.records} completed={state.status==='COMPLETED'} filter={filter}
          selectedKey={inlineKey} linkedKeys={linkedKeys} selection={selection} isOpen={isOpen} prioritized={prioritized} order={order} documentRecords={!wantReading} moves={learning.moves} onKeep={learning.keep}
          onToggle={record=>setToggledRecords(previous=>new Map(previous).set(record.key!,!isOpen(record)))} renderRow={renderValue}>
          {inline&&valueReview&&createPortal(valueReview,reviewHost)}
        </ReviewList>)}
    </div>
  </div>
}
