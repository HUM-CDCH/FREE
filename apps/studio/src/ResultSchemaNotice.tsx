import type { ResultSchemaRevision } from 'extraction/durable-types'
import { recordScopeLabel,resultSchemaFacts,resultSchemaLabel,type ShownSchema } from './resultSchema'
import { CHOOSE_RECORD_SCOPE } from '../shared/recordScopeWords'

/** A saved cut's values name their producers; the head's inputs may already have changed. */
export function ResultSchemaNotice({onSchema,...shown}:ShownSchema&{onSchema?:()=>void}) {
  const {state,current,controlled,readOnly}=shown
  const {ids,producing,mismatch,active,pending,continuing,sameScope,quiet}=resultSchemaFacts(shown)
  if(ids.length===0||quiet)return null
  const label=(revision:ResultSchemaRevision)=>`${current?.extractionSchemaId&&current.extractionSchemaId!==revision.extractionSchemaId?`${revision.name} · `:''}${resultSchemaLabel(revision)}`
  return <div className={`shrink-0 space-y-1 border-b border-line px-3 py-2 text-compact [overflow-wrap:anywhere] ${mismatch?'bg-stale-soft text-stale-ink':'text-ink-muted'}`} aria-label="Results template">
    <p className="m-0">{producing.some(revision=>!revision)?'The producing template revision could not be read.'
      :producing.length>1?`These results contain values from multiple template revisions: ${producing.map(revision=>label(revision!)).join(', ')}.`
        :`${mismatch?'These results use':'Made with'} ${label(producing[0]!)}.`}</p>
    {mismatch&&current&&<p className="m-0">The current template is revision {current.revisionNumber}{current.recordScope?` (${recordScopeLabel(current.recordScope)})`:''}.</p>}
    {pending&&<p className="m-0">Pending inputs use {resultSchemaLabel(pending)}.</p>}
    {controlled&&!readOnly&&state.pendingSelection&&<p className="m-0">Apply or discard the pending inputs before resuming.</p>}
    {continuing&&active&&current&&<p className="m-0">{state.status==='FAILED'?'Retry':'Resume'} continues this extraction with {resultSchemaLabel(active)}.{' '}
      {!current.recordScope?`${CHOOSE_RECORD_SCOPE} in Template before starting a new extraction.`
        :sameScope?'Use Change inputs to adopt a revised template, or stop this extraction and run again.'
          :'To use the current template, stop this extraction, then Run extraction. Its saved values and decisions stay.'}</p>}
    {mismatch&&onSchema&&<button type="button" className="cursor-pointer text-accent underline" onClick={onSchema}>Open Template</button>}
  </div>
}
