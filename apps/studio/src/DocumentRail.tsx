import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react'
import type { SchemaEditorController, SchemaEditorSnapshot } from './currentSchemaRevision'
import { computeGenerateAvailability } from './railWorkflow'
import DocumentHistory from './DocumentHistory'
import ValueHistory from './ValueHistory'
import type { CompareOpenRequest } from './ExtractionCompareView'
import { RailLayout, RailPanel, WorkflowCard, type RailView } from './RailLayout'
import RailChat, { type NextReview, type RailChatProps } from './RailChat'
import RegenerateDialog from './RegenerateDialog'
import type { MenuItem } from './ResultsMenu'
import SchemaPanel, { type SchemaPanelProps } from './SchemaPanel'
import { Button } from './ui'
import { PlayGlyph, RegenerateTemplateGlyph, RerunExtractionGlyph, StopGlyph } from './ui/icons'

/** A value history belongs to its field. A document history compares the displayed
 * result and decision versions, including a cut opened locally inside Results. */
export function ReviewHistory({ value, onBack, onCompare, ...history }:
  Omit<ComponentProps<typeof DocumentHistory>, 'onCompare'> & {
    value: { extractionId: string; valueId: string; name: string } | null
    onBack: () => void
    onCompare: (request: CompareOpenRequest) => void
  }) {
  const { projectContextId, sourceDocumentId, visible, refreshKey, shown, onOpen } = history
  if (value) return (
    <ValueHistory
      key={`${sourceDocumentId}:${value.extractionId}:${value.valueId}`}
      projectContextId={projectContextId}
      sourceDocumentId={sourceDocumentId}
      extractionId={value.extractionId}
      valueId={value.valueId}
      name={value.name}
      visible={visible}
      refreshKey={refreshKey}
      shownExtractionId={shown?.extractionId ?? null}
      onOpen={onOpen}
      onCompare={extractionId => onCompare({
        mode: 'runs', baselineExtractionId: extractionId, targetExtractionId: value.extractionId,
        targetCut: shown?.extractionId === value.extractionId ? shown.cut ?? undefined : undefined,
      })}
      onBack={() => {
        onBack()
        requestAnimationFrame(() => document.getElementById('rail-panel-history')?.focus())
      }}
    />
  )
  return (
    <DocumentHistory
      key={sourceDocumentId}
      {...history}
      onCompare={target => onCompare({
        mode: 'runs', baselineExtractionId: target.extractionId, baselineCut: target.cut,
        targetExtractionId: shown?.extractionId, targetCut: shown?.cut ?? undefined,
      })}
    />
  )
}

type Guidance = Pick<RailChatProps,
  'chat' | 'onGenerate' | 'run' | 'corrections' | 'control' | 'latest' | 'monitored' | 'readOnly' | 'readOnlyReason' | 'project' |
  'capabilities' | 'executableBlocker' | 'maxMessageLength' | 'recipients'>
type Template = Pick<SchemaPanelProps,
  'schema' | 'recordScope' | 'sourceDocumentName' | 'sourceRepresentationId' | 'schemaName' |
  'onClearDraft' | 'onRenameSchema' | 'previewWorkbook'>
type Workflow = Pick<ComponentProps<typeof WorkflowCard>, 'shown' | 'resultCount'> & {
  approved?: boolean
  requiresRecordScope?: boolean
  /** Hosts may offer a different next step in chat, such as applying a pending proposal before a run. */
  runUnavailableReason?: string | null
}

type DocumentRailProps = Pick<ComponentProps<typeof RailLayout>,
  'open' | 'view' | 'projectName' | 'onToggle' | 'onBack' | 'backTarget' | 'onHistory'> & {
  onView: (view: RailView) => void
  onCompare: (request: CompareOpenRequest) => void
  workflow: Workflow
  template: Template
  guidance: Guidance
  onReload?: () => void
  explainError?: (error: unknown) => string
  templatePlaceholder?: ReactNode
  extraHeader?: (iconButtonClass: string) => ReactNode
  alerts?: ReactNode
  extraPanels?: ReactNode
  resultsMenuItems?: readonly MenuItem[]
  results?: (slots: {
    headerSlot: HTMLDivElement | null
    historySlot: HTMLDivElement | null
    nextReview: NextReview | null
  }) => ReactNode
  history?: ReactNode
  compare?: (header: HTMLDivElement | null) => ReactNode
}

/** The card's own action: generating the template, or running this document's extraction. Its name is told apart from
 *  the chat step's options, which say the same things. One done once already (`again`) is an icon in the card's corner,
 *  its words the tooltip; a first one is a button with its words. */
type WorkflowAction = { label: string; icon?: ReactNode; again?: boolean; name: string; tone: 'positive' | 'secondary' | 'danger'; disabled: boolean; reason: string | null; run: () => void }
const actionVariant = { positive: 'positive', secondary: 'secondary', danger: 'outline-danger' } as const

function workflowActions(
  workflow: Workflow, guidance: Guidance, schema: SchemaEditorController, schemaSnap: SchemaEditorSnapshot,
  schemaReady: boolean, regenerate: () => void,
): WorkflowAction[] {
  const { chat, run, latest, readOnly, onGenerate } = guidance
  const actions: WorkflowAction[] = []
  if (readOnly) return actions
  if (schemaSnap.generating) {
    actions.push({
      label: 'Stop generating', icon: <StopGlyph />, name: 'Stop the template generation', tone: 'danger',
      disabled: Boolean(schemaSnap.committingGeneration),
      reason: schemaSnap.committingGeneration ? 'Saving generated template…' : null,
      run: () => schema.cancelGeneration(),
    })
  } else if (onGenerate || workflow.requiresRecordScope || guidance.recipients !== undefined) {
    const availability = computeGenerateAvailability({
      schemaSnap, hasSchemaTarget: Boolean(onGenerate), chatBusy: chat.asking !== null || chat.loading,
      requiresRecordScope: Boolean(workflow.requiresRecordScope),
    })
    actions.push(schemaReady
      ? { label: 'Regenerate template', icon: <RegenerateTemplateGlyph />, again: true, name: 'Generate the template again from the document',
          tone: 'secondary', ...availability, run: regenerate }
      : { label: 'Generate template', name: 'Generate the template from the document', tone: 'positive',
          ...availability, run: () => onGenerate?.(chat.instructions.text) })
  }
  if (run && !(latest && ['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'].includes(latest.status))) {
    const reason = !schemaReady ? 'create the template first' : workflow.runUnavailableReason !== undefined
      ? workflow.runUnavailableReason : run.available ? null : run.unavailableReason ?? 'it cannot start now'
    // The host may accept a one-time extraction token. Never pass the click event in its place.
    const start = () => run.start()
    actions.push(latest
      ? { label: 'Re-run extraction', icon: <RerunExtractionGlyph />, again: true, name: 'Extract this document again',
          tone: 'secondary', disabled: reason !== null, reason, run: start }
      : { label: 'Run extraction', icon: <PlayGlyph />, name: 'Extract this document', tone: schemaReady ? 'positive' : 'secondary',
          disabled: reason !== null, reason, run: start })
  }
  return actions
}

function TemplateNotice({ open, view, template: { schema }, onView, onReload, explainError }: Pick<DocumentRailProps,
  'open' | 'view' | 'template' | 'onView' | 'onReload' | 'explainError'>) {
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot, schema.snapshot)
  const [reloadingConflict, setReloadingConflict] = useState(false)
  const reloadingConflictRef = useRef(false)
  const conflictRevisionId =
    schemaSnap.save?.status === 'conflict'
      ? (schemaSnap.save.currentRevision?.schemaRevisionId ?? null)
      : null
  const [conflictReloadError, setConflictReloadError] = useState<{
    revisionId: string | null
    message: string
  } | null>(null)
  const shownConflictReloadError =
    conflictReloadError?.revisionId === conflictRevisionId
      ? conflictReloadError.message
      : null
  async function reloadConflict() {
    if (reloadingConflictRef.current) return
    const currentSave = schema.snapshot().save
    const targetRevisionId =
      currentSave?.status === 'conflict'
        ? (currentSave.currentRevision?.schemaRevisionId ?? null)
        : null
    reloadingConflictRef.current = true
    setReloadingConflict(true)
    setConflictReloadError(null)
    try {
      await schema.reloadFromServer()
      onReload?.()
    } catch (error) {
      setConflictReloadError({
        revisionId: targetRevisionId,
        message: explainError?.(error) ?? (error instanceof Error ? error.message : 'Could not reload the latest template.'),
      })
    } finally {
      reloadingConflictRef.current = false
      setReloadingConflict(false)
    }
  }
  if (!open || view === 'schema') return null
  return (
    schemaSnap.save?.status === 'conflict' ? (
      <div className="flex shrink-0 flex-col items-start gap-2 border-b border-line bg-danger-soft px-3 py-2.5" role="alert">
        <p className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">
          The template changed in another tab or window.
        </p>
        {shownConflictReloadError && (
          <p className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">
            {shownConflictReloadError}
          </p>
        )}
        <Button
          variant="outline-danger"
          disabled={reloadingConflict}
          onClick={() => void reloadConflict()}
        >
          {reloadingConflict ? 'Reloading…' : 'Reload latest template'}
        </Button>
      </div>
    ) : schemaSnap.input !== null ? (
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="alert">
        <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
          You have an unfinished template edit.
        </p>
        <Button onClick={() => onView('schema')}>Open edit</Button>
      </div>
    ) : (schemaSnap.historicalPreview !== null || schemaSnap.previewingRevisionId !== null) ? (
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="status">
        <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
          Viewing an older template revision.
        </p>
        <Button onClick={() => schema.closeHistoricalPreview()}>Close preview</Button>
      </div>
    ) : null
  )
}

/** All panels stay mounted across tab changes. Hosts provide their reader, navigation,
 * admission controls and transport without recreating the document workflow. */
export default function DocumentRail({
  open, onToggle, projectName, view, onView, onBack, backTarget, onHistory, onCompare,
  workflow, template, guidance, templatePlaceholder, onReload, explainError, alerts, extraHeader,
  extraPanels, results, history, compare, resultsMenuItems,
}: DocumentRailProps) {
  const { schema, recordScope, sourceDocumentName } = template
  const { chat, readOnly, onGenerate } = guidance
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot, schema.snapshot)
  const schemaReady = !templatePlaceholder && schemaSnap.view === 'editing'
  const [regenerating, setRegenerating] = useState<number | null>(null)
  const regenerate = () => setRegenerating(schemaSnap.replacementVersion)
  const canRegenerate = onGenerate && schemaReady && !readOnly && (!workflow.requiresRecordScope || schemaSnap.recordScope !== null)
  const actions = workflowActions(workflow, guidance, schema, schemaSnap, schemaReady, regenerate)
  const [nextReview, setNextReview] = useState<NextReview | null>(null)
  const [compareHeaderSlot, setCompareHeaderSlot] = useState<HTMLDivElement | null>(null)
  // Results renders its guidance and saved versions into the History view's body.
  const [historySlot, setHistorySlot] = useState<HTMLDivElement | null>(null)
  // Results draws its status line and ⓘ ⋯ in the header's free width, where they stand in for the view's title.
  const [chatActionsSlot, setChatActionsSlot] = useState<HTMLDivElement | null>(null)
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)
  const handleToggle = useCallback(() => {
    if (open) {
      const current = schema.snapshot()
      if (current.historicalPreview !== null || current.previewingRevisionId !== null) {
        schema.closeHistoricalPreview()
      }
    }
    onToggle()
  }, [open, onToggle, schema])
  useEffect(() => {
    if (
      (!open || view !== 'schema') &&
      (schemaSnap.historicalPreview !== null || schemaSnap.previewingRevisionId !== null)
    ) {
      schema.closeHistoricalPreview()
    }
  }, [open, view, schemaSnap.historicalPreview, schemaSnap.previewingRevisionId, schema])

  return (
    <RailLayout
      open={open}
      onToggle={handleToggle}
      projectName={projectName}
      view={view}
      backTarget={backTarget}
      onBack={onBack}
      onHistory={onHistory}
      headerActions={(iconButtonClass) => view === 'chat' ? (
        <>
          <div ref={setChatActionsSlot} className="flex shrink-0 items-center" />
          {extraHeader?.(iconButtonClass)}
        </>
      ) : (
        <>
          <div ref={setHeaderSlot} role="group" aria-label="Results status" hidden={view !== 'results'} className="flex min-w-0 flex-1 items-center gap-1" />
          <div ref={setCompareHeaderSlot} role="group" aria-label="Compare controls" hidden={view !== 'compare'} className="flex min-w-0 flex-1 items-center justify-end gap-1.5" />
        </>
      )}
    >
      {view === 'chat' && (
        <WorkflowCard
          template={schemaReady ? { nodes: schemaSnap.draft!.schemaNodes, scope: recordScope?.value, approved: workflow.approved } : undefined}
          generating={schemaSnap.generating}
          shown={workflow.shown}
          sourceDocumentName={sourceDocumentName}
          resultCount={workflow.resultCount}
          onView={onView}
          repeat={actions.some((action) => action.again) && (
            <div role="group" aria-label="Do again" className="flex shrink-0 gap-1.5">
              {actions.filter((action) => action.again).map((action) => (
                <span key={action.name} className="group relative">
                  <button type="button" aria-label={action.name} aria-description={action.reason ?? undefined} disabled={action.disabled} onClick={action.run}
                    className="grid size-9 cursor-pointer place-items-center rounded-control border border-line-strong bg-surface text-ink shadow-control outline-none transition-colors hover:bg-surface-muted focus-visible:border-accent disabled:cursor-default disabled:opacity-60 [&>svg]:size-5">
                    {action.icon}
                  </button>
                  <span aria-hidden="true" className="pointer-events-none absolute top-full right-0 z-20 mt-1.5 hidden w-max max-w-56 rounded-control bg-ink px-2 py-1 text-compact font-semibold text-white shadow-control group-hover:block group-has-focus-visible:block">
                    {action.label}
                    {action.reason && <span className="block font-normal opacity-80">Not now: {action.reason}</span>}
                  </span>
                </span>
              ))}
            </div>
          )}
          actions={actions.filter((action) => !action.again).map((action) => (
            <Button key={action.name} variant={actionVariant[action.tone]} aria-label={action.name} title={action.reason ? `${action.name}: ${action.reason}` : action.name}
              disabled={action.disabled} onClick={action.run}>{action.icon}{action.label}</Button>
          ))}
        />
      )}
      {alerts}
      {open && schemaReady && view !== 'schema' && schemaSnap.noteRewrites?.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2 text-compact">
          <span role="status">Your notes are unchanged.</span>
          <Button onClick={() => onView('schema')}>Review suggestions ({schemaSnap.noteRewrites.length})</Button>
        </div>
      )}
      <TemplateNotice open={open} view={view} template={template} onView={onView} onReload={onReload} explainError={explainError} />
      {extraPanels}
      <RailPanel view="schema" active={view}>
        {templatePlaceholder ?? (
          <SchemaPanel
            {...template}
            onGenerateInstructions={readOnly ? undefined : onGenerate}
            proposalReview={chat.proposalReview}
            revealed={chat.revealed}
            onRegenerate={canRegenerate ? regenerate : undefined}
            onCompareRevisions={(fromRevisionId, toRevisionId) => onCompare({ mode: 'template', fromRevisionId, toRevisionId })}
          />
        )}
      </RailPanel>
      <RailPanel view="results" active={view} scroll>
        {results ? results({ headerSlot, historySlot, nextReview }) : (
          <div className="flex h-full min-h-0 flex-col items-center justify-center px-6 text-center">
            <p className="m-0 text-content font-semibold text-ink">No results yet</p>
            {resultsMenuItems?.map(item => (
              <Button key={item.label} size="sm" disabled={Boolean(item.disabled)} title={item.disabled ?? undefined} onClick={item.onSelect}>{item.label}</Button>
            ))}
            <p className="mt-1.5 mb-0 max-w-[34ch] text-compact leading-snug text-ink-muted">
              {schemaReady ? 'Run extraction to apply the template across the source document.' : 'Create a template in the chat first, then run extraction.'}
            </p>
            {!readOnly && schemaReady && (
              <p className="mt-1.5 mb-0 max-w-full text-compact font-semibold text-ink [overflow-wrap:anywhere]">
                {workflow.runUnavailableReason ?? guidance.run?.unavailableReason ?? 'The chat offers Run extraction as its next step.'}
              </p>
            )}
          </div>
        )}
      </RailPanel>
      {onHistory && (
        <RailPanel view="history" active={view}>
          {history && <div className="p-3 pb-0">{history}</div>}
          <div ref={setHistorySlot} />
        </RailPanel>
      )}
      {compare && <RailPanel view="compare" active={view}>{compare(compareHeaderSlot)}</RailPanel>}
      <RailChat
        {...guidance}
        actionsSlot={chatActionsSlot}
        schema={schema}
        sourceDocumentName={sourceDocumentName}
        recordScope={recordScope}
        onRegenerate={canRegenerate ? regenerate : undefined}
        onCompareWithPrevious={(baselineExtractionId, targetExtractionId) => onCompare({ mode: 'runs', baselineExtractionId, targetExtractionId })}
        resultsShown={open && view === 'results'}
        templateShown={open && view === 'schema'}
        onShowView={onView}
        mode={view === 'chat' ? 'full' : 'step'}
        onReviewFollowing={setNextReview}
      />
      {regenerating === schemaSnap.replacementVersion && canRegenerate && onGenerate && (
        <RegenerateDialog instructions={chat.instructions} nodes={schemaSnap.draft!.schemaNodes} generating={schemaSnap.generating}
          error={chat.askError} onCancel={() => setRegenerating(null)} onRegenerate={onGenerate} />
      )}
    </RailLayout>
  )
}
