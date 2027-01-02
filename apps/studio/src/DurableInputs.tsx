import { selectionTargetKey as keyOfSelectionTarget, type SelectionTargetMeta } from '../shared/modelTargetKey'
import { useEffect, useRef, useState } from 'react'
import {
  articleSettingsSchema,
  canonicalExtractionSettings,
  canonicalUnified,
  UNIFIED_CATALOG_DEFAULTS,
  UNIFIED_CATALOG_DEFAULTS_VERSION,
} from 'extraction/extraction-method'
import type { DurableRead } from 'extraction/durable-types'
import type { ExtractionAttempt, ExtractionModelListing } from '../shared/extraction.contract'
import type { ModelConfig } from '../shared/modelConfig.contract'
import { useDurableApi } from './durableApi'
import { beginDurableInputEdit } from './durableInputEditing'
import { AdvancedTab } from './providerConfig/AdvancedTab'
import { resolvedExtractionMethod } from './providerConfig/advancedSettings'
import { pdfModelChoices, pdfModelDefault, textOnlyModel } from './providerConfig/pdfModels'
import { ListingPicker } from './providerConfig/ChoicePickers'
import { useProviderConfigDraft } from './providerConfig/useProviderConfigDraft'
import Button from './ui/Button'

const noProbe=()=>{}

const MAX_CATALOG_STAGE_RESERVE = Math.max(
  ...Object.values(UNIFIED_CATALOG_DEFAULTS[UNIFIED_CATALOG_DEFAULTS_VERSION].reserves),
)

function labelOfHistoricalTarget(target: SelectionTargetMeta | null | undefined, fallbackKey: string): string {
  if (!target) return fallbackKey
  const shortId = target.id?.trim() ? `#${target.id.trim().slice(0, 8)}` : ''
  const trimmedName = target.name?.trim() || ''
  const account = trimmedName
    ? (shortId ? `${trimmedName} (${shortId})` : trimmedName)
    : shortId
      ? `Connection (${shortId})`
      : ''
  const parts = [account, target.model, target.baseUrl].filter(Boolean)
  return parts.length > 0 ? `${parts.join(' · ')} (current run)` : fallbackKey
}

function limitsFromTargetMeta(target: SelectionTargetMeta | null | undefined): { contextTokens: number; maxTokens: number } | null {
  return typeof target?.contextTokens === 'number' && typeof target?.maxTokens === 'number'
    ? { contextTokens: target.contextTokens, maxTokens: target.maxTokens }
    : null
}

function combineTargetLimits(
  first: { contextTokens: number; maxTokens: number } | null,
  second: { contextTokens: number; maxTokens: number } | null,
): { contextTokens: number; maxTokens: number } | null {
  if (first && second) {
    return {
      contextTokens: Math.min(first.contextTokens, second.contextTokens),
      maxTokens: Math.min(first.maxTokens, second.maxTokens),
    }
  }
  return first ?? second
}

function parseOptionalPositiveInt(raw: string): { valid: boolean; value: number | null } {
  const trimmed = raw.trim()
  if (!trimmed) return { valid: true, value: null }
  if (!/^\d+$/.test(trimmed)) return { valid: false, value: null }
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? { valid: true, value: parsed } : { valid: false, value: null }
}

function parseOptionalConcurrency(raw: string): { valid: boolean; value: number | undefined } {
  const trimmed = raw.trim()
  if (!trimmed) return { valid: true, value: undefined }
  if (!/^\d+$/.test(trimmed)) return { valid: false, value: undefined }
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 4 ? { valid: true, value: parsed } : { valid: false, value: undefined }
}

/** The shared settings editor owns only this pending selection. It never
 * changes account settings or historical producing inputs. */
export function DurableInputs({attempt,state,acknowledged,currentSchema,locked=false,onSaved,onEdited,onCancel}:{
  attempt:ExtractionAttempt;state:DurableRead;acknowledged:number;currentSchema:string|null;locked?:boolean;onSaved:()=>void;onEdited:()=>Promise<void>;
  /** Closes the editor without saving: nothing pending is written, and the Extraction stays as editing left it. */
  onCancel:()=>void;
}) {
  const api=useDurableApi()
  const localSelectionControls=Boolean(api.capabilities?.localSelectionControls)
  const editor=useProviderConfigDraft({accountId:'',providers:[],scheduleProbe:noProbe,cancelProbe:noProbe,disposeProbe:noProbe})
  // One edit session per editing acknowledgement (`acknowledged` opened the editor): changes stay local, no later read
  // overwrites the draft, and Save is fenced by the acknowledgement's version. Acknowledging keeps the inputs the draft
  // starts from, so a read from just before it serves as well as one after.
  const [baseline,setBaseline]=useState(()=>({controlVersion:acknowledged,read:state}))
  const initialized=useRef<typeof baseline|null>(null)
  const selection=baseline.read.pendingSelection??baseline.read.selection
  const used=selection.method
  const pdfReader='reader' in used.settings
  const localTextCatalog=localSelectionControls && !pdfReader && attempt.strategy==='CATALOG'
  const resolvedMeta=(selection.resolved??{}) as { startPage?: number | null; catalogConcurrency?: number | null }
  const selectionTarget=(selection as { target?: SelectionTargetMeta | null }).target ?? null
  const selectionReasoningTarget=(selection as { reasoningTarget?: SelectionTargetMeta | null }).reasoningTarget ?? null
  const initialTargetId=keyOfSelectionTarget(selectionTarget)
  const rawInitialReasoningId=keyOfSelectionTarget(selectionReasoningTarget)
  const initialReasoningTargetId=
    rawInitialReasoningId && rawInitialReasoningId !== initialTargetId
      ? rawInitialReasoningId
      : ''
  const [schemaId,setSchemaId]=useState<string>(selection.schemaRevisionId)
  const [targetId,setTargetId]=useState<string>(initialTargetId)
  const [reasoningTargetId,setReasoningTargetId]=useState<string>(initialReasoningTargetId)
  const [startPageText,setStartPageText]=useState<string>(() => resolvedMeta.startPage != null ? String(resolvedMeta.startPage) : '')
  const [concurrencyText,setConcurrencyText]=useState<string>(() => resolvedMeta.catalogConcurrency != null ? String(resolvedMeta.catalogConcurrency) : '')
  const [listing,setListing]=useState<ExtractionModelListing|null>(null)
  const [error,setError]=useState<string|null>(null),[busy,setBusy]=useState(false)
  useEffect(()=> {
    if(initialized.current===baseline)return
    initialized.current=baseline
    // Populate historical controls from the selection alone. PDF selections carry no text-reader preferences.
    const config:ModelConfig={connections:[],routes:{interaction:null,schemaSuggestion:null},ingestionModels:{},
      extractionModels:used.models??{},extractionSettings:canonicalExtractionSettings(
        'article' in used.settings ? { article: articleSettingsSchema.parse(used.settings.article) } : 'unified' in used.settings ? {catalog:used.settings} : {})}
    editor.initialize(config)
    setSchemaId(selection.schemaRevisionId)
    setTargetId(initialTargetId)
    setReasoningTargetId(initialReasoningTargetId)
    setStartPageText(resolvedMeta.startPage != null ? String(resolvedMeta.startPage) : '')
    setConcurrencyText(resolvedMeta.catalogConcurrency != null ? String(resolvedMeta.catalogConcurrency) : '')
  },[baseline,selection.schemaRevisionId,initialTargetId,initialReasoningTargetId,used.models,used.settings,resolvedMeta.startPage,resolvedMeta.catalogConcurrency,editor])
  useEffect(()=> {
    const controller=new AbortController()
    void api.readExtractionModels(controller.signal).then(next=>{if(!controller.signal.aborted)setListing(next)})
      .catch(()=>{}) // Deployment defaults and the captured model keys remain visible.
    return()=>controller.abort()
  },[api])
  const parsedStartPage = localTextCatalog
    ? parseOptionalPositiveInt(startPageText)
    : { valid: true, value: null }
  const parsedConcurrency = localTextCatalog
    ? parseOptionalConcurrency(concurrencyText)
    : { valid: true, value: undefined }
  const effectiveTargetForLimits = localSelectionControls
    ? (targetId || listing?.defaults.fields || initialTargetId || null)
    : null
  const effectiveReasoningForLimits = localSelectionControls
    ? (reasoningTargetId && reasoningTargetId !== effectiveTargetForLimits ? reasoningTargetId : null)
    : null
  const fieldsLimits = localSelectionControls
    ? (effectiveTargetForLimits === initialTargetId && limitsFromTargetMeta(selectionTarget)
        ? limitsFromTargetMeta(selectionTarget)
        : (api.getTargetLimits?.(effectiveTargetForLimits) ?? limitsFromTargetMeta(selectionTarget)))
    : null
  const reasoningLimits = localSelectionControls && effectiveReasoningForLimits
    ? (effectiveReasoningForLimits === initialReasoningTargetId && limitsFromTargetMeta(selectionReasoningTarget)
        ? limitsFromTargetMeta(selectionReasoningTarget)
        : (api.getTargetLimits?.(effectiveReasoningForLimits) ?? null))
    : null
  const activeTargetLimits = localSelectionControls
    ? combineTargetLimits(fieldsLimits, reasoningLimits)
    : null
  const catalogBudgetIssues: string[] = []
  if (localTextCatalog && editor.draft && activeTargetLimits) {
    const unified = canonicalUnified(editor.draft.extractionSettings.catalog?.unified)
    const outputTokens = unified.output_tokens
    const inputTokens = unified.input_tokens
    if (outputTokens !== undefined && outputTokens > activeTargetLimits.maxTokens) {
      catalogBudgetIssues.push(
        `Reply budget (${outputTokens.toLocaleString('en-US')}) exceeds this connection’s maximum of ${activeTargetLimits.maxTokens.toLocaleString('en-US')} tokens.`,
      )
    }
    const effectiveOutput = outputTokens ?? MAX_CATALOG_STAGE_RESERVE
    if (effectiveOutput >= activeTargetLimits.contextTokens) {
      catalogBudgetIssues.push(
        `Reply budget (${effectiveOutput.toLocaleString('en-US')}) must be smaller than this connection’s context limit of ${activeTargetLimits.contextTokens.toLocaleString('en-US')} tokens.`,
      )
    }
    if (inputTokens !== undefined && inputTokens + effectiveOutput > activeTargetLimits.contextTokens) {
      catalogBudgetIssues.push(
        `Input + reply budget (${(inputTokens + effectiveOutput).toLocaleString('en-US')}) exceeds this connection’s context limit of ${activeTargetLimits.contextTokens.toLocaleString('en-US')} tokens.`,
      )
    }
  }
  const selectedReasoning = localSelectionControls
    ? listing?.models.find(model => model.key === (effectiveReasoningForLimits ?? effectiveTargetForLimits))
    : undefined
  const localIssues: string[] = [
    ...(!pdfReader && selectedReasoning && !selectedReasoning.roles.includes('reasoning')
      ? ['Choose a separate instruction model for Reasoning with NuExtract.'] : []),
    ...(!parsedStartPage.valid ? ['Start page must be a whole number (1 or higher).'] : []),
    ...(!parsedConcurrency.valid ? ['Concurrent requests must be between 1 and 4.'] : []),
    ...catalogBudgetIssues,
    ...(pdfReader && localSelectionControls && listing?.models.some(model =>
      model.images === false && (model.key === effectiveTargetForLimits || model.key === effectiveReasoningForLimits))
      ? ['Choose a model that can read PDF page images.'] : []),
    ...(pdfReader && !localSelectionControls && (textOnlyModel(editor.draft?.extractionModels.fields ?? pdfModelDefault(listing, 'fields'), listing)
      || textOnlyModel(editor.draft?.extractionModels.reasoning ?? pdfModelDefault(listing, 'reasoning'), listing))
      ? ['Choose a model that can read PDF page images.'] : []),
  ]
  const showModelPickers = !localSelectionControls || listing !== null
  // Every command moves the control version: a read past the baseline means these inputs were adopted, discarded or
  // replaced elsewhere, or that Save would conflict with another command.
  const stale=state.controlVersion>baseline.controlVersion
  const reload=async()=> {
    if(locked)return
    setBusy(true);setError(null)
    try {
      // Gone pending inputs are acknowledged again, which holds the Extraction paused while the draft is edited.
      if(state.pendingSelection)setBaseline({controlVersion:state.controlVersion,read:state})
      else {setBaseline(await beginDurableInputEdit(attempt.extractionId,api));await onEdited()}
    } catch(error){setError(error instanceof Error?error.message:'Unable to reload the draft.')}
    finally{setBusy(false)}
  }
  const save=async()=> {
    if(!editor.draft||locked||localIssues.length>0)return
    setBusy(true);setError(null)
    try {
      const method=resolvedExtractionMethod(editor.draft.extractionModels,editor.draft.extractionSettings,attempt.strategy,used.settings)
      const effectiveTargetId=localSelectionControls && listing ? (targetId || listing.defaults.fields || '') : ''
      const targetChanged = localSelectionControls && Boolean(effectiveTargetId) && effectiveTargetId !== initialTargetId
      const reasoningChanged = localSelectionControls && reasoningTargetId !== initialReasoningTargetId
      await api.saveSelection(attempt.extractionId,{
        expectedVersion:baseline.controlVersion,
        ...(localSelectionControls ? { expectedControlVersion: baseline.controlVersion } : {}),
        schemaRevisionId:schemaId,
        method,
        ...(targetChanged ? { targetId: effectiveTargetId } : {}),
        ...(reasoningChanged
          ? { reasoningTargetId: reasoningTargetId ? reasoningTargetId : null }
          : {}),
        ...(localTextCatalog
          ? {
              startPage:parsedStartPage.value,
              ...(parsedConcurrency.value!==undefined?{catalogConcurrency:parsedConcurrency.value}:{}),
            }
          : {}),
      })
      onSaved()
    } catch(error){setError(error instanceof Error?error.message:'Unable to save pending inputs.')}
    finally{setBusy(false)}
  }
  return <section aria-label="Revised inputs" className="space-y-3 border-t border-line pt-3">
    <p className="text-secondary">Changes apply after in-flight work is saved. Earlier values keep their producing template and settings. Editing cancels an earlier pending Resume.</p>
    <fieldset disabled={busy||locked} className="m-0 min-w-0 space-y-3 border-0 p-0">
      <label className="block text-secondary">Template to use next<select className="mt-1 w-full rounded-md border border-line bg-surface px-2 py-1 text-secondary" value={schemaId} onChange={event=>setSchemaId(event.target.value)}>
        <option value={selection.schemaRevisionId}>Keep selected template</option>
        {currentSchema&&currentSchema!==selection.schemaRevisionId&&<option value={currentSchema}>Current saved template</option>}
      </select></label>
      {editor.draft&&editor.saved&&<>
        {showModelPickers && (localSelectionControls && listing !== null ? (
          <div className="space-y-2.5">
            <p className="text-secondary">These choices apply only to this extraction. If they differ from your current models, choose Resume with saved models in Results after applying them.</p>
            <label className="block text-secondary">Field values model
              <ListingPicker ariaLabel="Field values model" group="Saved model connections" value={targetId}
                defaultKey={listing.defaults.fields}
                choices={[
                  ...listing.models.map(model=>({key:model.key,name:model.repo,serving:model.serving && (!pdfReader || model.images !== false)})),
                  ...(initialTargetId && !listing.models.some(model=>model.key===initialTargetId)
                    ? [{key:initialTargetId,name:labelOfHistoricalTarget(selectionTarget,initialTargetId),serving:true}]
                    : []),
                ]}
                unserved="Unavailable" onChange={(key:string)=>setTargetId(key)}/>
            </label>
            <label className="block text-secondary">Reasoning model
              <ListingPicker ariaLabel="Reasoning model" group="Saved model connections" value={reasoningTargetId}
                defaultKey={effectiveTargetForLimits ?? listing.defaults.fields}
                resetLabel="Follow field values model"
                choices={[
                  ...listing.models.filter(model=>model.roles.includes('reasoning')).map(model=>({key:model.key,name:model.repo,serving:model.serving && (!pdfReader || model.images !== false)})),
                  ...(initialReasoningTargetId && !listing.models.some(model=>model.key===initialReasoningTargetId)
                    ? [{key:initialReasoningTargetId,name:labelOfHistoricalTarget(selectionReasoningTarget,initialReasoningTargetId),serving:true}]
                    : []),
                ]}
                unserved="Unavailable" onChange={(key:string)=>setReasoningTargetId(key)}/>
            </label>
          </div>
        ) : (['fields','reasoning'] as const).map(role=><label key={role} className="block text-secondary">{role==='fields'?'Field values model':'Reasoning model'}
          <ListingPicker ariaLabel={role==='fields'?'Field values model':'Reasoning model'} group="Models this deployment runs" value={editor.draft!.extractionModels[role]??''}
            defaultKey={pdfReader ? pdfModelDefault(listing,role) : (listing?.textDefaults ?? listing?.defaults)?.[role]}
            choices={pdfReader ? pdfModelChoices(listing,role) : listing?.models.filter(model=>model.roles.includes(role)).map(model=>({key:model.key,name:model.repo,serving:model.serving}))??null}
            unserved="Not serving" onChange={(key:string)=>editor.setExtractionModel(role,key)}/>
        </label>))}
        {localTextCatalog && (
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block text-secondary">
              Start page (optional)
              <input
                type="text"
                inputMode="numeric"
                aria-label="Start page"
                placeholder="1"
                value={startPageText}
                onChange={event=>setStartPageText(event.target.value)}
                className="mt-1 w-full rounded-md border border-line bg-surface px-2 py-1 text-secondary"
              />
            </label>
            <label className="block text-secondary">
              Concurrent requests (1–4)
              <input
                type="text"
                inputMode="numeric"
                aria-label="Concurrent requests"
                placeholder="1"
                value={concurrencyText}
                onChange={event=>setConcurrencyText(event.target.value)}
                className="mt-1 w-full rounded-md border border-line bg-surface px-2 py-1 text-secondary"
              />
            </label>
          </div>
        )}
        {localTextCatalog && activeTargetLimits && (
          <p className="m-0 text-compact text-ink-muted">
            Connection limits: up to {activeTargetLimits.maxTokens.toLocaleString('en-US')} reply tokens, {activeTargetLimits.contextTokens.toLocaleString('en-US')} total context tokens.
          </p>
        )}
        {pdfReader ? (
          <p className="m-0 text-compact text-ink-muted">
            This extraction reads images of the original PDF pages. The reasoning model also receives page images to check derived values.
          </p>
        ) : (
          <AdvancedTab draft={editor.draft} saved={editor.saved} editor={editor}
            extractionStrategy={attempt.strategy==='ARTICLE'?'article':'catalog'} previousSettings={used.settings}/>
        )}
      </>}
      {editor.settingsIssues.map(issue=><p key={issue.path} role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{issue.message}</p>)}
      {localIssues.map(message=><p key={message} role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{message}</p>)}
      {stale&&<p role="status" className="text-secondary">The Extraction changed after this draft started.{' '}
        <Button onClick={()=>void reload()}>Reload draft</Button></p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="positive" disabled={stale||!editor.draft||editor.settingsIssues.length>0||localIssues.length>0} onClick={()=>void save()}>Save pending inputs</Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </fieldset>
    {error&&<p role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{error}</p>}
  </section>
}
