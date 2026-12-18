import { useId, useRef, useState, type ReactNode } from 'react'
import type { ExportChoices, ExportFormat } from 'extraction-result-export'
import type { SchemaNode } from 'extraction/schema'
import ExtractionResultExportControl from '../ExtractionResultExportControl'
import {
  batchExtractionProgress,
  byMostMissing,
  currentBatch,
  reviewableMember,
  supersededMember,
  type BatchExtraction,
} from '../../shared/batchExtraction.contract'
import { Button, Pill } from '../ui'
import { memberStatus, type StatusTone } from './batchExtractionStatus'
import { liveBatchEstimateFragment } from './ingestionEstimate'
import { batchStoppable } from '../stopBatchExtraction'
import { RECORD_SCOPE_WORDS } from '../../shared/recordScopeWords'

const statusInk: Record<StatusTone, string> = {
  neutral: 'text-ink-muted',
  accent: 'text-accent',
  success: 'text-green',
  danger: 'text-danger',
}

/** The little state dot every status rendering leads with. */
function StatusDot() {
  return (
    <span
      aria-hidden="true"
      className="size-1.5 shrink-0 rounded-full bg-current"
    />
  )
}

/** Bare dot-plus-label status text (the pill-less rendering). */
function StatusLine({
  tone,
  label,
  estimate = null,
}: {
  tone: StatusTone
  label: string
  estimate?: string | null
}) {
  return (
    <span
      className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-semibold ${statusInk[tone]}`}
    >
      <StatusDot />
      <span>{label}</span>
      {estimate && (
        <span aria-live="off" className="text-compact font-normal text-ink-muted">
          · {estimate}
        </span>
      )}
    </span>
  )
}

function RerunIcon() {
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 20 20"
      fill="none"
    >
      <path
        d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6M16.5 3v3.5H13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function GridIcon() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 20 20" fill="none">
      <path d="M3 3.5h14v13H3zM3 8h14M3 12.5h14M8 3.5v13" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  )
}

function DocumentIcon() {
  return (
    <svg
      aria-hidden="true"
      className="shrink-0"
      width="13"
      height="13"
      viewBox="0 0 20 20"
      fill="none"
    >
      <path
        d="M11.5 2.5H6.25A1.75 1.75 0 0 0 4.5 4.25v11.5a1.75 1.75 0 0 0 1.75 1.75h7.5a1.75 1.75 0 0 0 1.75-1.75V6.5l-4-4Zm0 0V6.5h4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function stamp(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
}

/** Status chip shared by the summary line and every member row. */
export function StatusPill({ tone, label }: { tone: StatusTone; label: string }) {
  return (
    <Pill tone={tone} className="gap-1.5">
      <StatusDot />
      {label}
    </Pill>
  )
}

function batchStatus(batch: BatchExtraction): {
  label: string
  tone: StatusTone
  running: boolean
} {
  // Each member keeps its own lifecycle: a paused, failed or stopped member is counted as such, never as a result.
  const counts = new Map<string, number>()
  for (const member of batch.members)
    counts.set(member.executionStatus, (counts.get(member.executionStatus) ?? 0) + 1)
  const active = ['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'].some((state) => counts.has(state))
  return {
    label: [...counts].map(([state, count]) => `${count} ${state.toLowerCase()}`).join(' · '),
    tone: counts.has('FAILED') ? 'danger' : active ? 'accent' : 'neutral',
    running: active,
  }
}

function batchSchemaLine(batch: BatchExtraction): string {
  return `${batch.extractionSchemaName} · Template Revision ${batch.schemaRevisionNumber}`
}

/** The batch's one spreadsheet: every member's saved values, one row per record, through the shared export options. */
function RetainedBatchExport({disabled,primary=false,schemaNodes,onExport}:{disabled:boolean;primary?:boolean;schemaNodes:readonly SchemaNode[];onExport:(format:ExportFormat,choices:ExportChoices)=>Promise<void>}) {
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null)
  const trigger=useRef<HTMLButtonElement>(null)
  const download=async(format:ExportFormat,choices:ExportChoices)=> {
    if(busy)return
    setBusy(true);setOpen(false);setError(null)
    try {await onExport(format,choices)}
    catch(error){setError(error instanceof Error?error.message:'Unable to export saved values.')}
    finally {setBusy(false)}
  }
  return <div className="space-y-1">
    <Button ref={trigger} variant={primary?'positive':'secondary'} disabled={disabled||busy} aria-busy={busy} aria-expanded={open} aria-haspopup="dialog" onClick={()=>setOpen(true)}>{busy?'Exporting…':'Export'}</Button>
    <ExtractionResultExportControl open={open} schemaNodes={schemaNodes} returnFocusRef={trigger} onDismiss={()=>setOpen(false)} onExport={(format,choices)=>void download(format,choices)}/>
    {error&&<p role="alert" className="text-secondary text-danger [overflow-wrap:anywhere]">{error}</p>}
  </div>
}

function selectionLine(batch: BatchExtraction): string {
  const count = batch.members.length
  const records = RECORD_SCOPE_WORDS[batch.strategy === 'CATALOG' ? 'records' : 'document'].short.toLowerCase()
  return `${count} Source Document${count === 1 ? '' : 's'} · ${records} each`
}

/** Where a settled batch stands for the researcher: what is left before it is done, or that it is. Null while it runs
 *  and for a pilot round, whose end is the schema's approval (the chat's review step leads there). */
function batchOutcome(batch: BatchExtraction, newest: ReadonlySet<string> | null): { done: boolean; title: string; detail: string } | null {
  if (batch.trial || batchStatus(batch).running) return null
  // A document run again since is that run's to review: its member here no longer holds the outcome back.
  const progress = batchExtractionProgress(currentBatch(batch, newest))
  const notExtracted = progress.total - progress.extracted
  const empty = progress.unreviewable > 0
    ? ` ${progress.unreviewable} ${progress.unreviewable === 1 ? 'document has' : 'documents have'} no values to review.` : ''
  if (notExtracted > 0)
    return { done: false, title: `${notExtracted} of ${progress.total} documents not extracted`,
      detail: `Open a failed or stopped document to see why, or Run again. The rest can be reviewed meanwhile.${empty}` }
  if (progress.needsReview > 0)
    return { done: false, title: `${progress.reviewed} of ${progress.reviewable} documents reviewed`,
      detail: `Open each document not yet marked Reviewed, check its values against the source, and mark it as reviewed. Then export.${empty}` }
  return { done: true, title: 'Batch Extraction complete',
    detail: `Every document is extracted and reviewed. Export the saved values as your dataset.${empty}` }
}

export function BatchExtractionHistory({
  batches,
  now,
  onOpen,
}: {
  batches: readonly BatchExtraction[]
  now?: number
  onOpen(batch: BatchExtraction): void
}) {
  if (batches.length === 0)
    return (
      <p className="py-6 text-center text-xs text-ink-muted">
        No Batch Extractions yet. Once the template is ready, the chat tries it
        on a few documents first, so you can catch a template issue before
        committing to the whole collection.
      </p>
    )
  return (
    <ul className="divide-y divide-line" aria-live="polite">
      {batches.map((batch) => {
        const status = batchStatus(batch)
        const progress = batchExtractionProgress(batch)
        const completed = progress.extracted
        const percent = progress.total > 0 ? (completed / progress.total) * 100 : 0
        return (
          <li key={batch.batchExtractionId}>
            {/* `-mx-2 px-2` keeps the hover fill wider than the text while the
                text itself stays flush with the panel heading. */}
            <button
              className="-mx-2 grid w-[calc(100%+1rem)] grid-cols-1 items-center gap-2 rounded-xs px-2 py-3.5 text-left outline-none hover:bg-line/20 sm:grid-cols-[1fr_13rem_auto] sm:gap-6"
              type="button"
              onClick={() => onOpen(batch)}
            >
              <span className="min-w-0">
                <span className="flex items-center gap-1.5">
                  <strong className="text-[12.5px] font-semibold text-ink">
                    <time dateTime={batch.createdAt}>{stamp(batch.createdAt)}</time>
                  </strong>
                  {batch.trial && (
                    <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[9.5px] font-semibold text-accent">
                      Trial
                    </span>
                  )}
                </span>
                <span className="mt-1 block truncate text-[11px] text-ink-muted" title={batchSchemaLine(batch)}>
                  {batchSchemaLine(batch)}
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <DocumentIcon />
                  {selectionLine(batch)}
                </span>
              </span>
              {status.running ? (
                <span className="w-full">
                  <StatusLine
                    tone={status.tone}
                    label={status.label}
                    estimate={liveBatchEstimateFragment(batch, now)}
                  />
                  {/* Same square-ended hard-stop track as PhaseProgress. */}
                  <span
                    aria-hidden="true"
                    className="mt-1.5 block h-0.5 w-full"
                    style={{
                      background: `linear-gradient(to right, var(--color-accent) ${percent}%, var(--color-line) ${percent}%)`,
                    }}
                  />
                </span>
              ) : (
                <span className="justify-self-start">
                  <StatusPill tone={status.tone} label={status.label} />
                </span>
              )}
              <span
                className="hidden shrink-0 text-[15px] font-bold leading-none text-ink-muted sm:block"
                aria-hidden="true"
              >
                ›
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function BatchExtractionMembers({
  batch,
  now,
  pinnedSchemaFailure,
  hasSuccessfulResult,
  coverageMessage,
  opening,
  canRunAgain,
  runAgainRefusal,
  runAgainMethod,
  documentName,
  exportSchemaNodes,
  onExport,
  onRetrySchema,
  onRunAgain,
  onOpenGridReview,
  onOpenMember,
  onStop,
  stopping = false,
  onResume,
  resuming = false,
  newest = null,
}: {
  batch: BatchExtraction
  now?: number
  pinnedSchemaFailure: string | null
  hasSuccessfulResult: boolean
  /** The pinned Schema Revision's fields, for the export's Rows represent choices; empty while it is unread. */
  exportSchemaNodes: readonly SchemaNode[]
  coverageMessage: string | null
  opening: boolean
  /** Run again submits the account's saved method, so it waits until that has been read. */
  canRunAgain: boolean
  /** Why this batch's Schema Revision cannot run again (no longer current, or its scope is not the batch's strategy). */
  runAgainRefusal: string | null
  /** The saved method Run again submits, with its loading, error and stale-settings refusal. */
  runAgainMethod: ReactNode
  documentName(sourceDocumentId: string): string
  onExport(format: ExportFormat, choices: ExportChoices): Promise<void>
  onRetrySchema(): void
  onRunAgain(): void
  /** Opens the review grid: every reviewable member's values, one row per record. */
  onOpenGridReview(): void
  /** Opens a member's document: on the member's own Extraction, or on its newest when none is named. */
  onOpenMember(sourceDocumentId: string, extractionId?: string): void
  /** The Extraction each of the project's documents shows (its newest); null when the server does not say. */
  newest?: ReadonlySet<string> | null
  /** Stops every member still at work; offered while one is. */
  onStop?(): void
  stopping?: boolean
  /** Resumes paused or interrupted batch members (Desktop host batch-level resume with consent). */
  onResume?(): void
  resuming?: boolean
}) {
  const status = batchStatus(batch)
  const outcome = batchOutcome(batch, newest)
  const runAgainRefusalId = useId()
  return (
    <>
      <div className="mb-5 flex flex-col gap-3 rounded-card border border-line bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0 text-[11px] text-ink-faint [overflow-wrap:anywhere]">
          {batchSchemaLine(batch)} · {selectionLine(batch)}
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <StatusLine
            tone={status.tone}
            label={status.label}
            estimate={status.running ? liveBatchEstimateFragment(batch, now) : null}
          />
          {onResume && (
            <Button size="sm" variant="positive" disabled={resuming || stopping} onClick={onResume}
              title="Resume paused or interrupted documents in this batch">
              {resuming ? 'Resuming…' : 'Resume batch'}
            </Button>
          )}
          {onStop && batchStoppable(batch) && (
            <Button size="sm" variant="danger" disabled={stopping} onClick={onStop}
              title="Stop every document still being extracted; finished ones keep their results">
              {stopping ? 'Stopping…' : '■ Stop'}
            </Button>
          )}
          <Button size="sm" variant="secondary" disabled={!hasSuccessfulResult} onClick={onOpenGridReview}
            title="Review every document's saved values side by side, one row per record">
            <GridIcon />
            Review in grid
          </Button>
          <RetainedBatchExport disabled={!hasSuccessfulResult} primary={outcome?.done ?? false} schemaNodes={exportSchemaNodes} onExport={onExport}/>
          <Button
            size="sm"
            variant="secondary"
            disabled={opening || !canRunAgain || runAgainRefusal !== null}
            aria-describedby={runAgainRefusal ? runAgainRefusalId : undefined}
            onClick={onRunAgain}
          >
            <RerunIcon />
            {opening ? 'Running again…' : 'Run again'}
          </Button>
        </div>
      </div>
      {outcome && (
        <div role="status" aria-label="Batch Extraction outcome"
          className={`mb-5 rounded-card border px-4 py-3 ${outcome.done ? 'border-green/40 bg-green-soft' : 'border-accent/30 bg-accent-ghost'}`}>
          <p className={`m-0 text-[12.5px] font-bold ${outcome.done ? 'text-green' : 'text-ink'}`}>
            {outcome.done && <span aria-hidden="true">✓ </span>}{outcome.title}
          </p>
          <p className="m-0 mt-1 text-[11.5px] leading-snug text-ink-muted">{outcome.detail}</p>
        </div>
      )}
      {runAgainRefusal && (
        <p id={runAgainRefusalId} className="mb-4 text-[11.5px] leading-snug text-ink-muted [overflow-wrap:anywhere]">
          {runAgainRefusal}
        </p>
      )}
      <div className="mb-4">{runAgainMethod}</div>
      {pinnedSchemaFailure && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <p className="min-w-0 text-[11.5px] leading-snug text-danger [overflow-wrap:anywhere]" role="alert">
            {pinnedSchemaFailure}
          </p>
          <Button size="sm" variant="secondary" onClick={onRetrySchema}>
            Retry Template Revision
          </Button>
        </div>
      )}
      {coverageMessage && (
        <p
          className="mb-4 text-[11.5px] leading-snug text-ink-muted [overflow-wrap:anywhere]"
          role="status"
        >
          {coverageMessage}
        </p>
      )}
      <div
        aria-hidden="true"
        className="grid grid-cols-[1fr_auto] items-center gap-6 border-b border-line pb-2 text-[11px] font-semibold text-ink-muted sm:grid-cols-[1fr_13rem_auto]"
      >
        <span>Documents</span>
        <span className="hidden sm:block">Status</span>
        <span className="hidden w-3 sm:block" />
      </div>
      <ul className="divide-y divide-line" aria-label="Batch Extraction members">
        {byMostMissing(batch.members).map((member) => {
          const memberState = memberStatus(member)
          // A document run again since: said here, and opened on that newer run, the one to review.
          const superseded = supersededMember(member, newest)
          const message = superseded ? 'This document has a newer run. Open it to review that one.' : memberState.message
          return (
            <li key={member.sourceDocumentId}>
              {/* `-mx-2 px-2`: hover fill wider than the text, text still flush
                  with the column headings above. */}
              <button
                className="-mx-2 grid w-[calc(100%+1rem)] grid-cols-[1fr_auto] items-center gap-6 rounded-xs px-2 py-3.5 text-left outline-none hover:bg-line/20 disabled:cursor-default disabled:hover:bg-transparent sm:grid-cols-[1fr_13rem_auto]"
                type="button"
                onClick={() => onOpenMember(member.sourceDocumentId, superseded ? undefined : member.extractionId)}
              >
                <span className="min-w-0">
                  <span className="flex min-w-0 items-center gap-2 text-ink-faint">
                    <DocumentIcon />
                    <span className="min-w-0 truncate text-[12.5px] font-semibold text-ink" title={documentName(member.sourceDocumentId)}>
                      {documentName(member.sourceDocumentId)}
                    </span>
                    {member.missingCount > 0 && reviewableMember(member) && (
                      <span className="shrink-0 text-[11px] text-ink-muted">{member.missingCount} missing</span>
                    )}
                  </span>
                  {message && (
                    <span
                      className={`mt-1 block pl-[21px] text-[11px] leading-snug [overflow-wrap:anywhere] ${superseded ? 'text-ink-muted' : statusInk[memberState.tone]}`}
                    >
                      {message}
                    </span>
                  )}
                </span>
                <span className="justify-self-start">
                  <StatusPill
                    tone={memberState.tone}
                    label={memberState.label}
                  />
                </span>
                <span
                  aria-hidden="true"
                  className="hidden shrink-0 text-[15px] font-bold leading-none text-ink-muted sm:block"
                >
                  ›
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </>
  )
}
